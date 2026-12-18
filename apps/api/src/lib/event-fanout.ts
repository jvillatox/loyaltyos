import type { MemberAggregate } from "@loyaltyos/badges";
import { BadgesService, createRepository, TiersService } from "@loyaltyos/badges";
import { deriveOrganizationId } from "@loyaltyos/core";
import type { NotificationChannel, Prisma, PrismaClient } from "@loyaltyos/db";
import { render } from "@loyaltyos/notifications";

import { workerPrisma } from "../db.js";
import { getBusinessMetrics } from "./business-metrics.js";
import { notificationsQueue } from "./notifications-setup.js";
import { getFanoutMigrationFinishedAt } from "./provision-db-roles.js";
import { createQueue } from "./queue.js";
import {
  forEachLegacyProgram,
  forEachOrganization,
  withOrganizationContext,
} from "./tenancy-sweeps.js";

// Phase 3e post-commit fan-out (docs/design/tenancy.md §6). The tier/badge/
// notification work that used to run fire-and-forget after a committed purchase
// now runs as a single idempotent queue job. All writes run in one transaction
// (the ambient transaction under `audit`/`enforce`, a plain interactive
// transaction under `off`); the completion marker `Event.fanoutCompletedAt` is set
// in the same transaction so a crash rolls the whole fan-out back and the
// retry/sweep re-runs it to convergence. Notification delivery is enqueued only
// after the transaction commits.

const fanoutQueue = createQueue("events.fanout");
const sweepQueue = createQueue("events.fanout-sweep");

// How old a processed-but-unfanned-out event must be before the sweep re-enqueues
// it. Leaves room for a fan-out job that is still in flight (its transaction has
// not committed yet, so `fanoutCompletedAt` is still NULL).
const FANOUT_SWEEP_GRACE_MS = 2 * 60 * 1000;

// Upper bound on how old a stale fan-out may be before the sweep stops recovering
// it. Beyond this the notification would be stale, and the sweep's lower bound
// (the fan-out migration finished_at) already excludes pre-migration history, so
// the window only needs to cover a lost enqueue observed within the last day.
// Configurable (ms) for closed-loop tests that backdate events far into the past.
const FANOUT_SWEEP_MAX_AGE_MS = resolveFanoutSweepMaxAgeMs();

function resolveFanoutSweepMaxAgeMs(): number {
  const raw = process.env.FANOUT_SWEEP_MAX_AGE_MS;
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 24 * 60 * 60 * 1000;
}

// Rows pulled per cursor page in the recovery sweep, so an organization with a
// large event history is drained in bounded batches rather than one unbounded
// findMany.
const FANOUT_SWEEP_BATCH_SIZE = 500;

const staleFanoutSelect = {
  id: true,
  memberId: true,
  programId: true,
  organizationId: true,
} as const;

export interface EventFanoutJob {
  eventId: string;
  // programId/organizationId establish the tenant context before the transaction
  // opens (the Event row cannot be read without context under `enforce`). The job
  // carries only these identifiers — the earn-time values are read from the
  // event's PointTransaction so a recovered job is identical to the original.
  programId: string;
  organizationId: string | null;
}

interface FanoutTrigger {
  triggerEvent: string;
  context: Record<string, unknown>;
}

interface Delivery {
  notificationId: string;
  organizationId: string | null;
}

// Member fields `createFanoutNotifications` needs for locale resolution and
// template rendering. Both a pre-fetched `MemberAggregate` (fan-out path) and a
// freshly read member row are normalized into this shape.
interface FanoutMember {
  id: string;
  email: string | null;
  phone: string | null;
  firstName: string | null;
  lastName: string | null;
  locale: string | null;
  programDefaultLocale: string | null;
  currentTier: string | null;
}

/** Enqueue the fan-out job for a committed event. `jobId` is deterministic so a
 * re-enqueue (e.g. by the sweep) dedupes against an in-flight job. Uses `.` as the
 * separator — BullMQ rejects `:` in a custom jobId unless it is the legacy 3-part
 * repeatable format. */
export async function enqueueEventFanout(job: EventFanoutJob): Promise<void> {
  await fanoutQueue.add("fanout", job, { jobId: `fanout.${job.eventId}` });
}

/** Worker processor: run the fan-out as one idempotent ambient transaction, then
 * enqueue notification delivery after commit. `db` defaults to the worker pool but
 * is injectable so the failure/idempotency tests can point it at a scratch DB. */
export async function processEventFanout(
  job: {
    id: string;
    data: Record<string, unknown>;
  },
  db: PrismaClient = workerPrisma,
  deliver: (deliveries: Delivery[]) => Promise<void> = enqueueDeliveries,
): Promise<void> {
  const data = job.data as unknown as EventFanoutJob;
  const { programId, organizationId } = data;

  await withOrganizationContext(
    organizationId ?? undefined,
    () => deriveOrganizationId(db, programId),
    async () => {
      // Run the writes on the transaction client so they are one atomic unit in
      // every tenancy mode — under `off` the ambient-tx extension routing is a
      // pass-through, so queries on `db` would escape the transaction.
      const deliveries = await db.$transaction(async (tx) =>
        runFanoutWrites(data, tx as unknown as PrismaClient),
      );
      await deliver(deliveries);
    },
  );
}

async function runFanoutWrites(data: EventFanoutJob, db: PrismaClient): Promise<Delivery[]> {
  const tiers = new TiersService(db);
  const badges = new BadgesService(db);
  const repo = createRepository(db);

  // The worker re-reads the Event (type, payload, member) from the database so the
  // fan-out uses the persisted payload — not a copy carried in the job — and a
  // sweep-recovered job behaves identically to the original enqueue.
  const event = await db.event.findUnique({
    where: { id: data.eventId },
    select: { id: true, memberId: true, type: true, payload: true, idempotencyKey: true },
  });
  if (!event?.memberId) return [];

  const { eventId } = data;
  const { memberId, type: eventType, payload, idempotencyKey } = event;
  const amount = recoverAmount(eventType, payload);

  // best-effort, mirrors the old post-commit lastActiveAt update
  try {
    await db.member.update({
      where: { id: memberId },
      data: { lastActiveAt: new Date() },
    });
  } catch {
    /* best-effort */
  }

  const triggers: FanoutTrigger[] = [];
  // The member aggregate is fetched once per purchase fan-out and shared by the
  // tier eval, badge eval, and notification locale resolution (docs/design/tenancy.md
  // §6 — the four member/event reads collapse to one).
  let member: MemberAggregate | null = null;

  if (eventType === "purchase" && amount > 0) {
    const earn = await resolveEarnTransaction(db, data.programId, eventType, idempotencyKey);
    if (earn) {
      triggers.push({
        triggerEvent: "points.earned",
        context: {
          points: earn.pointsEarned,
          balance: earn.balanceAfter,
          amount,
          transactionId: earn.transactionId,
        },
      });
    } else {
      getBusinessMetrics().fanoutEarnTransactionMissingTotal.inc({
        program_id: data.programId,
        event_type: eventType,
      });
      console.error(
        `[Fanout] earn transaction missing for event ${eventId} (${eventType}); ` +
          "skipping points.earned notification",
      );
    }

    member = await repo.findMemberAggregate(memberId);
    const recentEvents = member
      ? member.events.filter((e) => e.createdAt >= new Date(Date.now() - 365 * 24 * 60 * 60 * 1000))
      : [];

    const tierResult = await tiers.evaluateMember(memberId, data.programId, member);
    // The aggregate was fetched before the tier eval; if the tier changed, reflect
    // the new tier in memory so a badge condition on `currentTier` (or a
    // notification) sees the post-upgrade tier — no DB re-read (docs/design/tenancy.md §6).
    if (member && tierResult.changed) {
      member.currentTier = tierResult.currentTier?.name ?? null;
      member.currentTierId = tierResult.currentTier?.id ?? null;
      member.currentTierRank = tierResult.currentTier?.rank ?? null;
      member.currentTierRow = tierResult.currentTier ?? null;
    }
    if (tierResult.changed && tierResult.direction === "upgrade") {
      triggers.push({
        triggerEvent: "tier.changed",
        context: {
          previousTier: tierResult.previousTier?.name,
          currentTier: tierResult.currentTier?.name,
          direction: "upgrade",
        },
      });
    }

    const badgeResult = await badges.evaluateOnEvent(
      {
        type: eventType,
        memberId,
        programId: data.programId,
        amount,
        payload,
        organizationId: data.organizationId,
      },
      { aggregate: member, recentEvents },
    );
    for (const unlocked of badgeResult.unlocked) {
      triggers.push({
        triggerEvent: "badge.unlocked",
        context: { badgeId: unlocked.id, badgeName: unlocked.name, badgeType: unlocked.type },
      });
    }
  } else if (eventType === "registration") {
    const earn = await resolveEarnTransaction(db, data.programId, eventType, idempotencyKey);
    if (earn) {
      triggers.push({
        triggerEvent: "registration",
        context: {
          bonus: earn.pointsEarned,
          points: earn.pointsEarned,
          balance: earn.balanceAfter,
        },
      });
    } else {
      getBusinessMetrics().fanoutEarnTransactionMissingTotal.inc({
        program_id: data.programId,
        event_type: eventType,
      });
      console.error(
        `[Fanout] earn transaction missing for event ${eventId} (${eventType}); ` +
          "skipping registration notification",
      );
    }
  }

  const deliveries = await createFanoutNotifications(
    {
      eventId,
      memberId,
      programId: data.programId,
      organizationId: data.organizationId,
      triggers,
      member,
    },
    db,
  );

  // Completion marker, written atomically with the tier/badge/notification writes.
  await db.event.update({
    where: { id: eventId },
    data: { fanoutCompletedAt: new Date() },
  });

  return deliveries;
}

// Locale resolution + template selection, mirroring NotificationsService.sendTrigger
// (context._locale override is absent in the fan-out; no override is passed here).
function selectTemplates(
  templates: {
    id: string;
    triggerEvent: string | null;
    locale: string;
    channel: NotificationChannel;
    subject: string | null;
    bodyHtml: string | null;
    bodyText: string | null;
    transactional: boolean;
  }[],
  triggerEvent: string,
  resolvedLocale: string,
  programDefaultLocale: string | null,
): typeof templates {
  let selected = templates.filter(
    (t) => t.triggerEvent === triggerEvent && t.locale === resolvedLocale,
  );
  if (selected.length === 0 && programDefaultLocale && programDefaultLocale !== resolvedLocale) {
    selected = templates.filter(
      (t) => t.triggerEvent === triggerEvent && t.locale === programDefaultLocale,
    );
  }
  if (selected.length === 0 && resolvedLocale !== "es-MX") {
    selected = templates.filter((t) => t.triggerEvent === triggerEvent && t.locale === "es-MX");
  }
  return selected;
}

// Creates Notification rows (PENDING, or SKIPPED_OPT_OUT when opted out) inside the
// ambient transaction, using deterministic ids so a retry converges (skipDuplicates).
// Returns the ids to enqueue for delivery after commit.
async function createFanoutNotifications(
  opts: {
    eventId: string;
    memberId: string;
    programId: string;
    organizationId: string | null;
    triggers: FanoutTrigger[];
    member?: MemberAggregate | null;
  },
  db: PrismaClient,
): Promise<Delivery[]> {
  const { eventId, memberId, programId, organizationId, triggers } = opts;
  if (triggers.length === 0) return [];

  // Reuse the pre-fetched aggregate on the fan-out path; other callers fall back
  // to a member read (docs/design/tenancy.md §6).
  let member: FanoutMember;
  if (opts.member) {
    member = opts.member;
  } else {
    const dbMember = await db.member.findUnique({
      where: { id: memberId },
      include: {
        program: { select: { defaultLocale: true } },
        memberTiers: { where: { downgradedAt: null }, include: { tier: true } },
      },
    });
    if (!dbMember) return [];
    member = {
      id: dbMember.id,
      email: dbMember.email,
      phone: dbMember.phone,
      firstName: dbMember.firstName,
      lastName: dbMember.lastName,
      locale: dbMember.locale,
      programDefaultLocale: dbMember.program?.defaultLocale ?? null,
      currentTier: dbMember.memberTiers.find((mt) => !mt.downgradedAt)?.tier?.name ?? null,
    };
  }

  const templates = await db.notificationTemplate.findMany({ where: { programId } });
  const prefs = await db.memberNotificationPreferences.findMany({
    where: { memberId, programId },
  });
  const prefsByChannel = new Map(prefs.map((p) => [p.channel, p.optedIn]));

  const resolvedLocale = member.locale ?? member.programDefaultLocale ?? "es-MX";
  const programDefaultLocale = member.programDefaultLocale;

  const memberContext: Record<string, unknown> = {
    id: member.id,
    email: member.email,
    phone: member.phone,
    firstName: member.firstName,
    lastName: member.lastName,
    currentTier: member.currentTier,
  };

  const metadata: Record<string, unknown> = {};
  if (member.email) metadata.email = member.email;
  if (member.phone) metadata.phone = member.phone;

  const rows: {
    id: string;
    templateId: string;
    channel: NotificationChannel;
    subject: string | null;
    body: string | null;
    skip: boolean;
    skipReason: string | null;
  }[] = [];

  for (const trigger of triggers) {
    const matching = selectTemplates(
      templates,
      trigger.triggerEvent,
      resolvedLocale,
      programDefaultLocale,
    );
    const renderContext = { ...trigger.context, member: memberContext, _locale: resolvedLocale };

    for (const template of matching) {
      const body = template.bodyHtml
        ? render(template.bodyHtml, renderContext)
        : template.bodyText
          ? render(template.bodyText, renderContext)
          : null;
      const subject = template.subject ? render(template.subject, renderContext) : null;

      let skip = false;
      let skipReason: string | null = null;
      if (!template.transactional && prefsByChannel.get(template.channel) === false) {
        skip = true;
        skipReason = `Member opted out of ${template.channel} notifications`;
      }

      rows.push({
        id: `fanout.${eventId}.${template.id}`,
        templateId: template.id,
        channel: template.channel,
        subject,
        body,
        skip,
        skipReason,
      });
    }
  }

  if (rows.length === 0) return [];

  await db.notification.createMany({
    data: rows.map((r) => ({
      id: r.id,
      templateId: r.templateId,
      memberId,
      organizationId,
      channel: r.channel,
      subject: r.subject,
      body: r.body,
      metadata: metadata as Prisma.InputJsonValue,
      status: r.skip ? "SKIPPED_OPT_OUT" : "PENDING",
      ...(r.skip && r.skipReason ? { error: r.skipReason } : {}),
    })),
    skipDuplicates: true,
  });

  return rows.filter((r) => !r.skip).map((r) => ({ notificationId: r.id, organizationId }));
}

async function enqueueDeliveries(deliveries: Delivery[]): Promise<void> {
  for (const delivery of deliveries) {
    await notificationsQueue.add(
      "send",
      {
        notificationId: delivery.notificationId,
        organizationId: delivery.organizationId ?? undefined,
      },
      { jobId: `notify.${delivery.notificationId}` },
    );
  }
}

// `amount` is not persisted on the Event, so the worker re-derives it from the
// event `payload` (the same shape the request received). The earn-time values are
// read from the event's PointTransaction (resolved below by idempotency-key
// suffix), so a sweep-recovered notification is identical to the original enqueue.
function recoverAmount(type: string, payload: unknown): number {
  if (type !== "purchase") return 0;
  if (payload && typeof payload === "object" && "amount" in payload) {
    return Number((payload as Record<string, unknown>).amount);
  }
  return 0;
}

// Reads the earn-time values for an event from its PointTransaction, located by
// the idempotency-key suffix the request handler used when calling points.earn
// (`-earn` for purchase, `-bonus` for registration). Returns null when no such
// transaction exists — the caller then skips the earn notification rather than
// emitting zero values.
async function resolveEarnTransaction(
  db: PrismaClient,
  programId: string,
  eventType: string,
  eventIdempotencyKey: string,
): Promise<{ transactionId: string; pointsEarned: number; balanceAfter: number } | null> {
  const suffix = eventType === "purchase" ? "earn" : eventType === "registration" ? "bonus" : null;
  if (!suffix) return null;
  const tx = await db.pointTransaction.findUnique({
    where: {
      programId_idempotencyKey: {
        programId,
        idempotencyKey: `${eventIdempotencyKey}-${suffix}`,
      },
    },
    select: { id: true, amount: true, balanceAfter: true },
  });
  return tx
    ? { transactionId: tx.id, pointsEarned: tx.amount, balanceAfter: tx.balanceAfter }
    : null;
}

/** Reconstructs the fan-out jobs for processed events whose fan-out was never
 * completed (the commit → enqueue window, or a lost enqueue). Runs per-organization
 * (and per legacy program under `off`). Pure DB read — no enqueue — so the recovery
 * reconstruction is testable without Redis.
 *
 * The recovery window is bounded below so a v1.10.0 → this-release upgrade does not
 * re-enqueue the entire pre-migration history: `fanoutCompletedAt` is NULL for every
 * historical event (the column was just added), but those events were already fanned
 * out by the old fire-and-forget path. Only events created after the migration
 * finished (`finished_at` from `_prisma_migrations`) AND within the max-age window
 * are considered stale. Each scope is drained in cursor-paged batches so an
 * organization with a large history never triggers an unbounded findMany. */
export async function findStaleFanouts(db: PrismaClient = workerPrisma): Promise<EventFanoutJob[]> {
  const now = Date.now();
  const cutoff = new Date(now - FANOUT_SWEEP_GRACE_MS);
  const maxAgeLower = new Date(now - FANOUT_SWEEP_MAX_AGE_MS);
  const migrationFinishedAt = await getFanoutMigrationFinishedAt(db);
  const lowerBound =
    migrationFinishedAt && migrationFinishedAt.getTime() > maxAgeLower.getTime()
      ? migrationFinishedAt
      : maxAgeLower;

  const jobs: EventFanoutJob[] = [];

  await forEachOrganization(async (organizationId) => {
    await collectStaleFanouts(
      db,
      {
        organizationId,
        processed: true,
        fanoutCompletedAt: null,
        createdAt: { lt: cutoff, gte: lowerBound },
      },
      jobs,
    );
  }, db);

  await forEachLegacyProgram(async (programId) => {
    await collectStaleFanouts(
      db,
      {
        programId,
        processed: true,
        fanoutCompletedAt: null,
        createdAt: { lt: cutoff, gte: lowerBound },
      },
      jobs,
    );
  }, db);

  return jobs;
}

async function collectStaleFanouts(
  db: PrismaClient,
  where: Prisma.EventWhereInput,
  jobs: EventFanoutJob[],
): Promise<void> {
  let cursor: string | undefined;
  for (;;) {
    const events = await db.event.findMany({
      where,
      select: staleFanoutSelect,
      orderBy: { id: "asc" },
      take: FANOUT_SWEEP_BATCH_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (events.length === 0) break;

    for (const event of events) {
      if (!event.memberId) continue;
      jobs.push({
        eventId: event.id,
        programId: event.programId,
        organizationId: event.organizationId,
      });
    }

    if (events.length < FANOUT_SWEEP_BATCH_SIZE) break;
    const lastEvent = events[events.length - 1];
    if (!lastEvent) break;
    cursor = lastEvent.id;
  }
}

/** Re-enqueue the stale fan-out jobs found by `findStaleFanouts`. Idempotent: the
 * deterministic `jobId` dedupes against an in-flight job. `enqueue` is injectable so
 * the recovery test can observe the reconstructed jobs without Redis. */
export async function sweepStaleFanouts(
  db: PrismaClient = workerPrisma,
  enqueue: (job: EventFanoutJob) => Promise<void> = enqueueEventFanout,
): Promise<{
  reenqueued: number;
}> {
  const jobs = await findStaleFanouts(db);
  for (const job of jobs) {
    await enqueue(job);
  }
  return { reenqueued: jobs.length };
}

/** Schedule the periodic recovery sweep (every 2 minutes, matching the grace
 * window). */
export async function scheduleEventFanoutSweep(): Promise<void> {
  await sweepQueue.add(
    "stale-fanout-sweep",
    {},
    {
      repeat: { pattern: "*/2 * * * *" },
      removeOnComplete: true,
      removeOnFail: 10,
    },
  );
}
