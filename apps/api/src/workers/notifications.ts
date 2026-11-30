import { notificationsService } from "../lib/notifications-setup.js";
import { createWorker } from "../lib/queue.js";
import {
  resolveNotificationOrganizationId,
  withOrganizationContext,
} from "../lib/tenancy-sweeps.js";

export function startNotificationsWorker(): void {
  createWorker("notifications", async (job) => {
    const { notificationId, organizationId } = job.data as {
      notificationId: string;
      organizationId?: string;
    };
    await withOrganizationContext(
      organizationId,
      () => resolveNotificationOrganizationId(notificationId),
      () => notificationsService.deliver(notificationId),
    );
  });

  console.log("[Worker] Notifications worker started");
}
