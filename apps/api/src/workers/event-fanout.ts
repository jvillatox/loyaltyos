import { processEventFanout, sweepStaleFanouts } from "../lib/event-fanout.js";
import { createWorker } from "../lib/queue.js";
import { resolveFanoutWorkerConcurrency } from "../lib/worker-config.js";

export function startEventFanoutWorker(): void {
  createWorker(
    "events.fanout",
    async (job) => {
      await processEventFanout(job);
    },
    { concurrency: resolveFanoutWorkerConcurrency() },
  );

  console.log("[Worker] Event fan-out worker started");
}

export function startEventFanoutSweepWorker(): void {
  createWorker("events.fanout-sweep", async () => {
    const { reenqueued } = await sweepStaleFanouts();
    if (reenqueued > 0) {
      console.log(`[Worker] Event fan-out sweep: re-enqueued ${String(reenqueued)} stale fan-outs`);
    }
  });

  console.log("[Worker] Event fan-out sweep worker started");
}
