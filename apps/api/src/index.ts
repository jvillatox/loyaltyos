import { initTracing } from "@loyaltyos/telemetry";

// Must be first — initializes OpenTelemetry before any module creates connections
await initTracing("loyaltyos-api");

import { buildApp, getBullMQMetrics, prisma } from "./app.js";
import {
  assertMasterKeyConfigured,
  assertNoDefaultApiKey,
  assertTenancyAdminAuthReady,
  assertTenantBackfillComplete,
  assertTenantDbRole,
} from "./lib/boot-guards.js";
import { getBusinessMetrics } from "./lib/business-metrics.js";
import { setupApprecioFallback } from "./lib/coalition-setup.js";
import { scheduleEventFanoutSweep } from "./lib/event-fanout.js";
import {
  scheduleGiftCardExpiration,
  scheduleOutstandingBalanceRefresh,
} from "./lib/giftcard-setup.js";
import { scheduleMemberTokenCleanup } from "./lib/member-session-token-setup.js";
import { schedulePointAdjustmentExpiry } from "./lib/point-adjustment-setup.js";
import { schedulePointsExpiry, schedulePointsSettlement } from "./lib/points-job-setup.js";
import { installProcessGuards } from "./lib/process-guard.js";
import { createQueue } from "./lib/queue.js";
import { forEachLegacyProgram, forEachOrganization } from "./lib/tenancy-sweeps.js";
import { startEventFanoutSweepWorker, startEventFanoutWorker } from "./workers/event-fanout.js";
import {
  startGiftCardExpireWorker,
  startGiftCardGenerateWorker,
  startOutstandingBalanceWorker,
} from "./workers/giftcards.js";
import { startMemberTokenCleanupWorker } from "./workers/member-session-tokens.js";
import { startNotificationsWorker } from "./workers/notifications.js";
import { startPointAdjustmentExpiryWorker } from "./workers/point-adjustments.js";
import { startPointsExpiryWorker, startPointsSettlementWorker } from "./workers/points-jobs.js";

const app = await buildApp();

// Fail loudly (log + metric) instead of crashing silently on a background
// fire-and-forget rejection or a stray uncaught exception (docs/design/tenancy.md §6).
installProcessGuards((err, context) => {
  app.log.error({ err }, context);
});

// Register the deprecated APPRECIO_* env fallback (single-program installs only).
await setupApprecioFallback();

// Production boot guards — refuse to start without a strong master key, or
// while the seeded dev-key is active.
try {
  assertMasterKeyConfigured();
  await assertNoDefaultApiKey();
  await assertTenantDbRole();
  await assertTenancyAdminAuthReady();
  await assertTenantBackfillComplete();
} catch (err) {
  console.error(`FATAL: ${(err as Error).message}`);
  process.exit(1);
}

// Start
const port = Number(process.env.PORT_API) || 3000;
const host = process.env.HOST ?? "0.0.0.0";

try {
  await app.listen({ port, host });
  app.log.info(`Server running on http://${host}:${String(port)}`);

  // Start workers after HTTP server is listening. Inline workers are the default
  // (single-process deployment); START_INLINE_WORKERS=false offloads them to a
  // dedicated worker process (worker.ts / dist/worker.js) so request-path CPU can
  // be measured independently of the background fan-out.
  if (process.env.START_INLINE_WORKERS !== "false") {
    startEventFanoutWorker();
    startEventFanoutSweepWorker();
    startNotificationsWorker();
    startGiftCardGenerateWorker();
    startGiftCardExpireWorker();
    startOutstandingBalanceWorker();
    startMemberTokenCleanupWorker();
    startPointAdjustmentExpiryWorker();
    startPointsSettlementWorker();
    startPointsExpiryWorker();
  }
  await scheduleGiftCardExpiration();
  await scheduleOutstandingBalanceRefresh();
  await scheduleEventFanoutSweep();
  await scheduleMemberTokenCleanup();
  await schedulePointAdjustmentExpiry();
  await schedulePointsSettlement();
  await schedulePointsExpiry();

  // Collect BullMQ queue depth metrics periodically
  const bullmqMetrics = getBullMQMetrics();
  if (bullmqMetrics) {
    const queueGauge = bullmqMetrics.bullmqQueueDepth;
    const queueNames = [
      "events.fanout",
      "events.fanout-sweep",
      "notifications",
      "giftcards.batch.generate",
      "giftcards.expire",
      "giftcards.outstanding-balance.refresh",
      "member-session-tokens.cleanup",
      "point-adjustments.expire",
      "points.settle-pending",
      "points.expire",
    ];
    const queues = queueNames.map((name) => createQueue(name));

    const collectQueueMetrics = async () => {
      for (let i = 0; i < queueNames.length; i++) {
        const name = queueNames[i];
        const queue = queues[i];
        if (!name || !queue) continue;
        try {
          const counts = await queue.getJobCounts();
          queueGauge.set({ queue: `${name}_waiting` }, counts.waiting ?? 0);
          queueGauge.set({ queue: `${name}_active` }, counts.active ?? 0);
          queueGauge.set({ queue: `${name}_delayed` }, counts.delayed ?? 0);
          queueGauge.set({ queue: `${name}_completed` }, counts.completed ?? 0);
          queueGauge.set({ queue: `${name}_failed` }, counts.failed ?? 0);
        } catch {
          // Queue not connected yet — skip
        }
      }
    };

    setInterval(() => {
      void collectQueueMetrics();
    }, 15_000);
    void collectQueueMetrics();

    // Active members hourly gauge — per-organization (org-scoped)
    setInterval(
      () => {
        void (async () => {
          try {
            await forEachOrganization(async (organizationId) => {
              const programs = await prisma.program.findMany({
                where: { organizationId },
                select: { id: true },
              });
              const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
              for (const { id } of programs) {
                const count = await prisma.member.count({
                  where: { programId: id, lastActiveAt: { gt: oneHourAgo } },
                });
                getBusinessMetrics().activeMembersTotal.set({ program_id: id }, count);
              }
            });
            await forEachLegacyProgram(async (programId) => {
              const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
              const count = await prisma.member.count({
                where: { programId, lastActiveAt: { gt: oneHourAgo } },
              });
              getBusinessMetrics().activeMembersTotal.set({ program_id: programId }, count);
            });
          } catch (err) {
            app.log.error({ err }, "active members scheduler failed");
          }
        })();
      },
      60 * 60 * 1000,
    ); // hourly
  }
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

export { app, prisma };
