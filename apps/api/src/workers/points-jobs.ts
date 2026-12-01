import { PointsService } from "@loyaltyos/core";

import { prisma } from "../db.js";
import { sendExpiryReminders } from "../lib/points-reminder.js";
import { createWorker } from "../lib/queue.js";
import { forEachLegacyProgram, forEachOrganization } from "../lib/tenancy-sweeps.js";

const points = new PointsService(prisma);

async function settlePendingForOrg(organizationId: string): Promise<number> {
  const programs = await prisma.program.findMany({
    where: { organizationId, holdDays: { gt: 0 } },
    select: { id: true },
  });
  let settled = 0;
  for (const { id } of programs) {
    settled += await points.settlePending(id);
  }
  return settled;
}

async function expireForOrg(
  organizationId: string,
): Promise<{ expired: number; reminded: number }> {
  const programs = await prisma.program.findMany({
    where: { organizationId },
    select: { id: true },
  });
  let expired = 0;
  let reminded = 0;
  for (const { id } of programs) {
    expired += await points.expire(id);
    reminded += await sendExpiryReminders(id);
  }
  return { expired, reminded };
}

export function startPointsSettlementWorker(): void {
  createWorker("points.settle-pending", async () => {
    let settled = 0;
    await forEachOrganization(async (organizationId) => {
      settled += await settlePendingForOrg(organizationId);
    });
    await forEachLegacyProgram(async (programId) => {
      settled += await points.settlePending(programId);
    });
    console.log(`[Worker] Points settlement: ${String(settled)} transactions settled`);
  });

  console.log("[Worker] Points settlement worker started");
}

export function startPointsExpiryWorker(): void {
  createWorker("points.expire", async () => {
    let expired = 0;
    let reminded = 0;
    await forEachOrganization(async (organizationId) => {
      const result = await expireForOrg(organizationId);
      expired += result.expired;
      reminded += result.reminded;
    });
    await forEachLegacyProgram(async (programId) => {
      expired += await points.expire(programId);
      reminded += await sendExpiryReminders(programId);
    });
    console.log(
      `[Worker] Points expiry: ${String(expired)} lots/accounts expired, ${String(reminded)} reminders sent`,
    );
  });

  console.log("[Worker] Points expiry worker started");
}
