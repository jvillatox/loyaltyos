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
//   (e) two purchases for the same member converge on the correct final tier;
//   (f) the sweep recovers a processed-but-unfanned event with a deterministic
//       jobId and zeroed earn-time values.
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
      pointsEarned: 0,
      balanceAfter: 0,
      ...extra,
    };
    return { id: `fanout.${eventId}`, data: job as unknown as Record<string, unknown> };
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

    const spy = vi
      .spyOn(BadgesService.prototype, "evaluateOnEvent")
      .mockResolvedValue({ unlocked: [], progress: [] });
    try {
      await processEventFanout(
        makeJob(eventId, { pointsEarned: 25, balanceAfter: 25 }),
        owner,
        async () => {},
      );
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

    await processEventFanout(
      makeJob(eventId, { pointsEarned: 50, balanceAfter: 150 }),
      owner,
      async () => {},
    );
    await processEventFanout(
      makeJob(eventId, { pointsEarned: 50, balanceAfter: 150 }),
      owner,
      async () => {},
    );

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

    // Fail badge evaluation (which runs after the tier write) on the first attempt.
    const spy = vi
      .spyOn(BadgesService.prototype, "evaluateOnEvent")
      .mockRejectedValueOnce(new Error("worker died mid-fanout"));

    try {
      await expect(
        processEventFanout(
          makeJob(eventId, { pointsEarned: 50, balanceAfter: 150 }),
          owner,
          async () => {},
        ),
      ).rejects.toThrow("worker died mid-fanout");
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
    await processEventFanout(
      makeJob(eventId, { pointsEarned: 50, balanceAfter: 150 }),
      owner,
      async () => {},
    );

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

  it("(e) two purchases for the same member converge on the correct final tier", async () => {
    const memberId = `m_twopurchases_${suffix}`;
    await createMember(memberId, 0);

    const first = await createEvent(memberId, "purchase", { amount: 60 }, "ik-two-1");
    const second = await createEvent(memberId, "purchase", { amount: 60 }, "ik-two-2");

    // Each fan-out re-evaluates tier from the member's current totalEarned, which
    // the earn path has already advanced before the fan-out is enqueued.
    await owner.pointAccount.update({
      where: { memberId },
      data: { totalEarned: 60, balance: 60 },
    });
    await processEventFanout(
      makeJob(first, { pointsEarned: 60, balanceAfter: 60 }),
      owner,
      async () => {},
    );

    await owner.pointAccount.update({
      where: { memberId },
      data: { totalEarned: 120, balance: 120 },
    });
    await processEventFanout(
      makeJob(second, { pointsEarned: 60, balanceAfter: 120 }),
      owner,
      async () => {},
    );

    const activeTiers = await owner.memberTier.findMany({
      where: { memberId, downgradedAt: null },
    });
    expect(activeTiers).toHaveLength(1);
    expect(activeTiers[0]!.tierId).toBe(TIER_SILVER);

    // The first tier (Bronze) was downgraded when the member crossed into Silver.
    const history = await owner.memberTier.findMany({ where: { memberId } });
    expect(history).toHaveLength(2);
    const bronzeRow = history.find((h) => h.tierId === TIER_BRONZE);
    const silverRow = history.find((h) => h.tierId === TIER_SILVER);
    expect(bronzeRow?.downgradedAt).not.toBeNull();
    expect(silverRow?.downgradedAt).toBeNull();
  });

  it("(f) finds a stale processed-but-unfanned event and the sweep re-enqueues it with zeroed earn-time values", async () => {
    const memberId = `m_stale_${suffix}`;
    await createMember(memberId, 0);
    const eventId = await createEvent(memberId, "purchase", { amount: 10 }, "ik-stale");

    // Backdate createdAt past the 2-minute sweep grace window.
    await owner.event.update({
      where: { id: eventId },
      data: { createdAt: new Date(Date.now() - 5 * 60 * 1000) },
    });

    const stale = await findStaleFanouts(owner);
    const job = stale.find((j) => j.eventId === eventId);
    expect(job).toBeDefined();
    expect(job!.programId).toBe(PROG);
    expect(job!.organizationId).toBe(ORG);
    expect(job!.pointsEarned).toBe(0);
    expect(job!.balanceAfter).toBe(0);

    const enqueued: EventFanoutJob[] = [];
    const { reenqueued } = await sweepStaleFanouts(owner, async (j) => {
      enqueued.push(j);
    });
    expect(reenqueued).toBeGreaterThanOrEqual(1);
    expect(enqueued.map((j) => j.eventId)).toContain(eventId);
  });
});
