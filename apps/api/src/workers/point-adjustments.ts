import { expirePendingAdjustments } from "../lib/point-adjustments.js";
import { createWorker } from "../lib/queue.js";
import { forEachOrganization } from "../lib/tenancy-sweeps.js";

export function startPointAdjustmentExpiryWorker(): void {
  createWorker("point-adjustments.expire", async () => {
    let count = 0;
    await forEachOrganization(async (organizationId) => {
      count += await expirePendingAdjustments(new Date(), organizationId);
    });
    console.log(`[Worker] Point adjustment expiry: ${String(count)} requests expired`);
  });

  console.log("[Worker] Point adjustment expiry worker started");
}
