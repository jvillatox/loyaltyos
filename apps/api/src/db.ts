import type { PrismaClient } from "@loyaltyos/db";
import { createPrismaClient, loadDotEnv } from "@loyaltyos/db";
import { createTenantPrismaClient, resolveTenantRlsMode } from "@loyaltyos/tenancy";

import { getBusinessMetrics } from "./lib/business-metrics.js";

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

// Background workers (BullMQ fan-out, sweeps) use a separate pool so their
// queries never compete with the API's connection budget. The size is
// configurable and conservative by default; see CHANGELOG.md's upgrade notes for
// the total per-instance connection budget (API pool + worker pool).
function resolveWorkerPoolSize(): number {
  const raw = process.env.WORKER_DB_POOL_SIZE;
  const value = raw === undefined || raw === "" ? 0 : Number(raw);
  return Number.isInteger(value) && value > 0 ? value : 5;
}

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
