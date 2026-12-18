// Post-commit fan-out (docs/design/tenancy.md §6) against a real PostgreSQL
// database. Runs only when TEST_DATABASE_URL is set. It builds a scratch database
// (full schema, no RLS policies — the fan-out worker runs under the default
// `off` mode), seeds a program with tiers + badge + notification template, then
// drives `processEventFanout` / `findStaleFanouts` / `sweepStaleFanouts` directly
// with an injected client (no Redis — delivery is stubbed). It verifies:
//   (a) a non-purchase/non-registration event still refreshes lastActiveAt;
//   (b) the worker re-reads the Event by id and passes the persisted payload to
//       badges.evaluateOnEvent (not `{}` nor a copy carried in the job);
//   (c) one job = one ambient transaction, idempotent as a unit (re-running it
//       does not duplicate tier, badge, or notification);
//   (d) a write that fails mid-way rolls the whole fan-out back and a retry
//       converges without duplication;
//   (e) two concurrent purchases for the same member converge on a single
//       active tier;
//   (f) the sweep recovers a processed-but-unfanned event and re-enqueues a job
//       that carries only identifiers (earn-time values are read back from the
//       event's PointTransaction);
//   (g) a purchase whose PointTransaction is missing skips the earn notification
//       (no zero-valued notification is ever emitted);
//   (h) a badge conditioned on the member's tier unlocks in the same fan-out as
//       the tier upgrade (the shared aggregate is refreshed in memory after the
//       tier eval — no DB re-read).
//   (i) the recovery sweep does NOT re-enqueue pre-migration history (events
//       whose fanoutCompletedAt is NULL only because the column was just added):
//       a historical processed event (createdAt before the migration finished_at)
//       is skipped and creates no notification, while a post-migration event
//       whose enqueue was lost IS recovered.
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BadgesService } from "@loyaltyos/badges";
import { createPrismaClient, type PrismaClient } from "@loyaltyos/db";
import type { Prisma } from "@loyaltyos/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  findStaleFanouts,
  processEventFanout,
  sweepStaleFanouts,
  type EventFanoutJob,
} from "../lib/event-fanout.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (process.env.CI === "true" && !databaseUrl) {
  throw new Error("TEST_DATABASE_URL is required in CI (event fan-out tests must not be skipped)");
}

const SCRATCH_DB = "loyaltyos_test_event_fanout";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..", "..", "..");
const configPath = join(repoRoot, "apps", "api", "prisma.config.ts");
const prismaBin = join(repoRoot, "apps", "api", "node_modules", ".bin", "prisma");

function scratchUrl(): string {
  const url = new URL(databaseUrl!);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
}

describe.skipIf(!databaseUrl)("event fan-out (PostgreSQL)", () => {
  let owner: PrismaClient;

  const suffix = Date.now().toString();
  const ORG = `org_fanout_${suffix}`;
  const PROG = `prog_fanout_${suffix}`;
  const TIER_BRONZE = `tier_bronze_${suffix}`;
  const TIER_SILVER = `tier_silver_${suffix}`;
  const BADGE = `badge_spend_${suffix}`;
  const BADGE_TIER = `badge_tier_${suffix}`;
  const TEMPLATE_EARNED = `tmpl_earned_${suffix}`;

  beforeAll(async () => {
    const admin = createPrismaClient({ connectionString: databaseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${SCRATCH_DB}"`);
    await admin.$disconnect();

    execSync(`"${prismaBin}" migrate deploy --config "${configPath}"`, {
      env: { ...process.env, DATABASE_URL: scratchUrl() },
      stdio: "pipe",
    });

    owner = createPrismaClient({ connectionString: scratchUrl() });
    // Simulate a v1.10.0 → this-release upgrade: pin the fan-out completion
    // migration's finished_at to ~1h ago so a post-migration event backdated past
    // the 2-minute grace window (5 min ago) still falls after the sweep's lower
    // bound, while a pre-migration historical event (2h ago) falls before it. The
    // migration itself records finished_at ≈ now on a fresh scratch DB, which
    // would otherwise leave no window for a "new" stale event to be recovered.
    await owner.$executeRawUnsafe(
      `UPDATE "_prisma_migrations" SET "finished_at" = $1 WHERE "migration_name" = '20261210000000_add_event_fanout_completed_at'`,
      new Date(Date.now() - 60 * 60 * 1000),
    );
    await owner.organization.deleteMany({ where: { id: "org_default" } });
    await owner.organization.create({ data: { id: ORG, name: "Fanout Org" } });
    await owner.program.create({
      data: { id: PROG, name: "Fanout Prog", organizationId: ORG, defaultLocale: "es-MX" },
    });
    await owner.tier.create({
      data: {
        id: TIER_BRONZE,
        programId: PROG,
        organizationId: ORG,
        name: "Bronze",
        rank: 1,
        minPoints: 0,
      },
    });
    await owner.tier.create({
      data: {
        id: TIER_SILVER,
        programId: PROG,
        organizationId: ORG,
        name: "Silver",
        rank: 2,
        minPoints: 100,
      },
    });
    await owner.badge.create({
      data: {
        id: BADGE,
        programId: PROG,
        organizationId: ORG,
        name: "Big Spender",
        type: "ACHIEVEMENT",
        conditions: { all: [{ field: "totalSpent", gte: 100 }] },
      },
    });
    await owner.notificationTemplate.create({
      data: {
        id: TEMPLATE_EARNED,
        programId: PROG,
        organizationId: ORG,
        name: "Points Earned",
        locale: "es-MX",
        channel: "EMAIL",
        triggerEvent: "points.earned",
        transactional: false,
        bodyHtml: "Earned {{points}} pts (balance {{balance}})",
      },
    });
  }, 60_000);

  afterAll(async () => {
    await owner?.$disconnect();
    const admin = createPrismaClient({ connectionString: databaseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
    await admin.$disconnect();
  }, 30_000);

  async function createMember(memberId: string, totalEarned: number): Promise<void> {
    await owner.member.create({
      data: {
        id: memberId,
        programId: PROG,
        organizationId: ORG,
        email: `${memberId}@test.dev`,
        locale: "es-MX",
      },
    });
    await owner.pointAccount.create({
      data: { memberId, programId: PROG, organizationId: ORG, balance: totalEarned, totalEarned },
    });
  }

  async function createEvent(
    memberId: string,
    type: string,
    payload: unknown,
    idempotencyKey: string,
    processed = true,
  ): Promise<string> {
    const event = await owner.event.create({
      data: {
        programId: PROG,
        organizationId: ORG,
        memberId,
        type,
        payload: payload as Prisma.InputJsonValue,
        idempotencyKey,
        processed,
        processedAt: processed ? new Date() : null,
      },
    });
    return event.id;
  }

  function makeJob(
    eventId: string,
    extra: Partial<EventFanoutJob> = {},
  ): { id: string; data: Record<string, unknown> } {
    const job: EventFanoutJob = {
      eventId,
      programId: PROG,
      organizationId: ORG,
      ...extra,
    };
    return { id: `fanout.${eventId}`, data: job as unknown as Record<string, unknown> };
  }

  // Creates the EARN PointTransaction the fan-out resolves by idempotency key
  // (`<eventIdempotencyKey>-earn`), mirroring what points.earn wrote during the
  // request. The fan-out reads amount/balanceAfter/transactionId from this row.
  async function createEarnTransaction(
    memberId: string,
    eventIdempotencyKey: string,
    amount: number,
    balanceAfter: number,
  ): Promise<void> {
    const account = await owner.pointAccount.findUniqueOrThrow({ where: { memberId } });
    await owner.pointTransaction.create({
      data: {
        accountId: account.id,
        programId: PROG,
        organizationId: ORG,
        type: "EARN",
        amount,
        balanceAfter,
        source: "test:earn",
        idempotencyKey: `${eventIdempotencyKey}-earn`,
      },
    });
  }

  it("(a) refreshes lastActiveAt for a non-purchase/non-registration member event", async () => {
    const memberId = `m_lastactive_${suffix}`;
    await createMember(memberId, 0);
    const eventId = await createEvent(memberId, "login", { ip: "1.2.3.4" }, "ik-login");

    await processEventFanout(makeJob(eventId), owner, async () => {});

    const member = await owner.member.findUniqueOrThrow({ where: { id: memberId } });
    expect(member.lastActiveAt).not.toBeNull();
  });

  it("(b) passes the persisted Event payload (not a copy in the job) to badges.evaluateOnEvent", async () => {
    const memberId = `m_payload_${suffix}`;
    await createMember(memberId, 0);
    const payload = { amount: 25, channel: "web", sku: "ABC-123" };
    const eventId = await createEvent(memberId, "purchase", payload, "ik-payload");
    await createEarnTransaction(memberId, "ik-payload", 25, 25);

    const spy = vi
      .spyOn(BadgesService.prototype, "evaluateOnEvent")
      .mockResolvedValue({ unlocked: [], progress: [] });
    try {
      await processEventFanout(makeJob(eventId), owner, async () => {});
      expect(spy).toHaveBeenCalledTimes(1);
      const event = spy.mock.calls[0]![0]!;
      expect(event.memberId).toBe(memberId);
      expect(event.programId).toBe(PROG);
      expect(event.type).toBe("purchase");
      expect(event.amount).toBe(25);
      expect(event.payload).toEqual(payload);
    } finally {
      spy.mockRestore();
    }
  });

  it("(c) is idempotent: re-running the fan-out does not duplicate tier, badge, or notification", async () => {
    const memberId = `m_idem_${suffix}`;
    await createMember(memberId, 150);
    const eventId = await createEvent(memberId, "purchase", { amount: 50 }, "ik-idem");
    await createEarnTransaction(memberId, "ik-idem", 50, 150);

    await processEventFanout(makeJob(eventId), owner, async () => {});
    await processEventFanout(makeJob(eventId), owner, async () => {});

    const notifications = await owner.notification.findMany({ where: { memberId } });
    expect(notifications).toHaveLength(1);

    const activeTiers = await owner.memberTier.findMany({
      where: { memberId, downgradedAt: null },
    });
    expect(activeTiers).toHaveLength(1);
    expect(activeTiers[0]!.tierId).toBe(TIER_SILVER);

    const memberBadges = await owner.memberBadge.findMany({ where: { memberId } });
    expect(memberBadges).toHaveLength(1);
  });

  it("(d) rolls back the whole fan-out when a write fails mid-way; a retry converges without duplication", async () => {
    const memberId = `m_crash_${suffix}`;
    await createMember(memberId, 150);
    const eventId = await createEvent(memberId, "purchase", { amount: 50 }, "ik-crash");
    await createEarnTransaction(memberId, "ik-crash", 50, 150);

    // Fail badge evaluation (which runs after the tier write) on the first attempt.
    const spy = vi
      .spyOn(BadgesService.prototype, "evaluateOnEvent")
      .mockRejectedValueOnce(new Error("worker died mid-fanout"));

    try {
      await expect(processEventFanout(makeJob(eventId), owner, async () => {})).rejects.toThrow(
        "worker died mid-fanout",
      );
    } finally {
      spy.mockRestore();
    }

    // The whole transaction rolled back: no tier, no badge, no notification, no
    // completion marker, and lastActiveAt was not left behind.
    expect(await owner.memberTier.findMany({ where: { memberId } })).toHaveLength(0);
    expect(await owner.memberBadge.findMany({ where: { memberId } })).toHaveLength(0);
    expect(await owner.notification.findMany({ where: { memberId } })).toHaveLength(0);
    expect(
      (await owner.member.findUniqueOrThrow({ where: { id: memberId } })).lastActiveAt,
    ).toBeNull();
    const afterCrash = await owner.event.findUniqueOrThrow({ where: { id: eventId } });
    expect(afterCrash.fanoutCompletedAt).toBeNull();

    // Retry converges to exactly one of each.
    await processEventFanout(makeJob(eventId), owner, async () => {});

    const activeTiers = await owner.memberTier.findMany({
      where: { memberId, downgradedAt: null },
    });
    expect(activeTiers).toHaveLength(1);
    expect(activeTiers[0]!.tierId).toBe(TIER_SILVER);
    expect(await owner.memberBadge.findMany({ where: { memberId } })).toHaveLength(1);
    expect(await owner.notification.findMany({ where: { memberId } })).toHaveLength(1);
    const afterRetry = await owner.event.findUniqueOrThrow({ where: { id: eventId } });
    expect(afterRetry.fanoutCompletedAt).not.toBeNull();
  });

  it("(e) two concurrent purchases for the same member converge on a single active tier", async () => {
    const memberId = `m_twopurchases_${suffix}`;
    await createMember(memberId, 0);

    const first = await createEvent(memberId, "purchase", { amount: 60 }, "ik-two-1");
    const second = await createEvent(memberId, "purchase", { amount: 60 }, "ik-two-2");
    await createEarnTransaction(memberId, "ik-two-1", 60, 60);
    await createEarnTransaction(memberId, "ik-two-2", 60, 120);

    // Both earn transactions have already advanced totalEarned to 120 before the
    // fan-out jobs are enqueued, so both jobs re-evaluate tier against the same
    // final balance. Under FANOUT_WORKER_CONCURRENCY > 1 they run in parallel and
    // race on the check-then-act tier assignment (current-tier read → createMemberTier).
    await owner.pointAccount.update({
      where: { memberId },
      data: { totalEarned: 120, balance: 120 },
    });

    // Real concurrency: run both jobs at once. The partial unique index on active
    // tiers (MemberTier(memberId) WHERE downgradedAt IS NULL) makes the loser of the
    // race fail with a unique violation (P2002); BullMQ would retry it, so we mirror
    // that here and assert the retry converges to a no-op.
    const jobEventIds = [first, second];
    const settled = await Promise.allSettled(
      jobEventIds.map((eventId) => processEventFanout(makeJob(eventId), owner, async () => {})),
    );

    const retryEventIds: string[] = [];
    settled.forEach((result, i) => {
      if (result.status === "rejected") {
        expect((result.reason as { code?: string }).code).toBe("P2002");
        retryEventIds.push(jobEventIds[i]!);
      }
    });

    for (const eventId of retryEventIds) {
      await processEventFanout(makeJob(eventId), owner, async () => {});
    }

    const activeTiers = await owner.memberTier.findMany({
      where: { memberId, downgradedAt: null },
    });
    expect(activeTiers).toHaveLength(1);
    expect(activeTiers[0]!.tierId).toBe(TIER_SILVER);
  });

  it("(f) the sweep recovers a stale event and re-enqueues a job carrying only identifiers", async () => {
    const memberId = `m_stale_${suffix}`;
    await createMember(memberId, 0);
    const eventId = await createEvent(memberId, "purchase", { amount: 10 }, "ik-stale");
    await createEarnTransaction(memberId, "ik-stale", 10, 10);

    // Backdate createdAt past the 2-minute sweep grace window.
    await owner.event.update({
      where: { id: eventId },
      data: { createdAt: new Date(Date.now() - 5 * 60 * 1000) },
    });

    const stale = await findStaleFanouts(owner);
    const job = stale.find((j) => j.eventId === eventId);
    expect(job).toBeDefined();
    // The reconstructed job carries only identifiers — the earn-time values are
    // read back from the PointTransaction, never zeroed.
    expect(job).toEqual({ eventId, programId: PROG, organizationId: ORG });

    const enqueued: EventFanoutJob[] = [];
    const { reenqueued } = await sweepStaleFanouts(owner, async (j) => {
      enqueued.push(j);
    });
    expect(reenqueued).toBeGreaterThanOrEqual(1);
    expect(enqueued.map((j) => j.eventId)).toContain(eventId);

    // Processing the recovered job resolves the earn-time values from the
    // PointTransaction (identical to the original enqueue).
    await processEventFanout(makeJob(eventId), owner, async () => {});
    const notification = await owner.notification.findFirst({
      where: { memberId, templateId: TEMPLATE_EARNED },
    });
    expect(notification?.body).toBe("Earned 10 pts (balance 10)");
  });

  it("(g) skips the earn notification when the event's PointTransaction is missing", async () => {
    const memberId = `m_missingtx_${suffix}`;
    await createMember(memberId, 0);
    // No createEarnTransaction — the purchase has no matching PointTransaction.
    const eventId = await createEvent(memberId, "purchase", { amount: 10 }, "ik-missing");

    await processEventFanout(makeJob(eventId), owner, async () => {});

    // No "points.earned" notification is emitted — never a zero-valued one.
    const notifications = await owner.notification.findMany({ where: { memberId } });
    expect(notifications).toHaveLength(0);

    // The fan-out still completed (tier/badge evaluation ran, completion marker set).
    const after = await owner.event.findUniqueOrThrow({ where: { id: eventId } });
    expect(after.fanoutCompletedAt).not.toBeNull();
  });

  it("(h) a badge conditioned on the tier unlocks in the same fan-out as the upgrade", async () => {
    const memberId = `m_tierbadge_${suffix}`;
    await createMember(memberId, 50);

    // The member is already Bronze; the tier-conditioned badge unlocks when they
    // reach Silver. This badge is created here (not in the shared seed) so the
    // idempotency tests (c)/(d) still count exactly one unlocked badge.
    await owner.memberTier.create({
      data: { memberId, tierId: TIER_BRONZE, organizationId: ORG },
    });
    await owner.badge.create({
      data: {
        id: BADGE_TIER,
        programId: PROG,
        organizationId: ORG,
        name: "Silver Member",
        type: "STATUS",
        conditions: { all: [{ field: "currentTier", eq: "Silver" }] },
      },
    });

    // The purchase earns enough to cross the Silver threshold (100).
    const eventId = await createEvent(memberId, "purchase", { amount: 100 }, "ik-tierbadge");
    await createEarnTransaction(memberId, "ik-tierbadge", 100, 150);
    await owner.pointAccount.update({
      where: { memberId },
      data: { totalEarned: 150, balance: 150 },
    });

    await processEventFanout(makeJob(eventId), owner, async () => {});

    const activeTier = await owner.memberTier.findFirst({
      where: { memberId, downgradedAt: null },
    });
    expect(activeTier?.tierId).toBe(TIER_SILVER);

    // The tier-conditioned badge unlocked in the SAME fan-out, not one purchase
    // later: without the in-memory aggregate refresh after tier eval, the badge
    // would still see the pre-upgrade tier (Bronze) and unlock on the next purchase.
    const tierBadge = await owner.memberBadge.findUnique({
      where: { memberId_badgeId: { memberId, badgeId: BADGE_TIER } },
    });
    expect(tierBadge?.unlockedAt).not.toBeNull();
  });

  it("(i) does not re-enqueue pre-migration history; recovers only post-migration stale events", async () => {
    // Historical member event created BEFORE the fan-out migration ran (beforeAll
    // pinned finished_at to ~1h ago). Its fanoutCompletedAt is NULL only because
    // the column was just added — it was already fanned out by the old path.
    const historicalMemberId = `m_hist_${suffix}`;
    await createMember(historicalMemberId, 0);
    const historicalEventId = await createEvent(
      historicalMemberId,
      "purchase",
      { amount: 25 },
      "ik-hist",
    );
    await createEarnTransaction(historicalMemberId, "ik-hist", 25, 25);
    await owner.event.update({
      where: { id: historicalEventId },
      data: { createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
    });

    // A post-migration event whose enqueue was lost: processed, fanoutCompletedAt
    // still NULL, older than the 2-minute grace window but after finished_at.
    const newMemberId = `m_new_${suffix}`;
    await createMember(newMemberId, 0);
    const newEventId = await createEvent(newMemberId, "purchase", { amount: 10 }, "ik-new");
    await createEarnTransaction(newMemberId, "ik-new", 10, 10);
    await owner.event.update({
      where: { id: newEventId },
      data: { createdAt: new Date(Date.now() - 5 * 60 * 1000) },
    });

    const staleIds = (await findStaleFanouts(owner)).map((j) => j.eventId);
    expect(staleIds).toContain(newEventId);
    expect(staleIds).not.toContain(historicalEventId);

    // Processing the recovered job creates exactly the new event's notification;
    // the historical event produces none.
    await processEventFanout(makeJob(newEventId), owner, async () => {});
    const newNotifications = await owner.notification.findMany({
      where: { memberId: newMemberId, templateId: TEMPLATE_EARNED },
    });
    expect(newNotifications).toHaveLength(1);

    const historicalNotifications = await owner.notification.findMany({
      where: { memberId: historicalMemberId },
    });
    expect(historicalNotifications).toHaveLength(0);
  });
});
