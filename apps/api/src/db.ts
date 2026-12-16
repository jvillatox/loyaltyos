import type { PrismaClient } from "@loyaltyos/db";
import { createPrismaClient, loadDotEnv } from "@loyaltyos/db";
import { createTenantPrismaClient, resolveTenantRlsMode } from "@loyaltyos/tenancy";

import { getBusinessMetrics } from "./lib/business-metrics.js";
import { resolveWorkerPoolSize } from "./lib/worker-config.js";

// Re-exported for the DB-role integration tests, which call it explicitly to
// make DATABASE_URL (and the owner URL/password) available at runtime.
export { loadDotEnv };

loadDotEnv();

const globalForPrisma = globalThis as unknown as {
  basePrisma: PrismaClient | undefined;
  workerBasePrisma: PrismaClient | undefined;
  prisma: PrismaClient | undefined;
  workerPrisma: PrismaClient | undefined;
};

const devLog: ("query" | "info" | "warn" | "error")[] =
  process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"];

const basePrisma =
  globalForPrisma.basePrisma ??
  createPrismaClient({
    log: devLog,
  });

// Wrap a base client with the tenancy extension (docs/design/tenancy.md §2.2).
// The mode is read lazily per query so TENANCY_RLS is honored at runtime; under
// the default `off` this is behaviorally transparent. `onMissingContext` is only
// invoked under `audit`.
function wrapTenant(base: PrismaClient): PrismaClient {
  return createTenantPrismaClient(base, {
    mode: resolveTenantRlsMode,
    onMissingContext: (model, operation) => {
      console.warn(
        `[tenancy] tenant-scoped query on "${model}" (${operation}) ran without tenant context`,
      );
      try {
        getBusinessMetrics().tenantMissingContextTotal.inc({ model });
      } catch {
        // metrics not initialized yet — the warning above still fires.
      }
    },
  });
}

export const prisma = globalForPrisma.prisma ?? wrapTenant(basePrisma);

const workerBasePrisma =
  globalForPrisma.workerBasePrisma ??
  createPrismaClient({
    log: devLog,
    poolSize: resolveWorkerPoolSize(),
  });

export const workerPrisma = globalForPrisma.workerPrisma ?? wrapTenant(workerBasePrisma);

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.basePrisma = basePrisma;
  globalForPrisma.prisma = prisma;
  globalForPrisma.workerBasePrisma = workerBasePrisma;
  globalForPrisma.workerPrisma = workerPrisma;
}
