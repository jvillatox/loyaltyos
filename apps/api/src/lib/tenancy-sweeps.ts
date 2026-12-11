import { Prisma } from "@loyaltyos/db";
import { resolveTenantRlsMode, runWithTenant } from "@loyaltyos/tenancy";

import { prisma } from "../db.js";
import { getBusinessMetrics } from "./business-metrics.js";
import {
  LIST_ORGS_FUNCTION,
  ORG_FOR_GIFTCARD_BATCH_FUNCTION,
  ORG_FOR_NOTIFICATION_FUNCTION,
} from "./provision-db-roles.js";

// Minimal surface needed to enumerate orgs / resolve an org from a tenant row.
// `prisma` (the extended client) satisfies it; `$queryRawUnsafe` bypasses the
// tenancy extension so the SECURITY DEFINER functions run without a tenant
// context (they read tenant tables as their owner regardless of RLS).
interface OrgLookupDb {
  $queryRawUnsafe: <T = unknown>(query: string, ...values: unknown[]) => Promise<T>;
}

export interface OrgSweepFailure {
  organizationId: string;
  error: unknown;
}

export interface OrgSweepSummary {
  processed: number;
  failed: OrgSweepFailure[];
}

// True when `error` is the Postgres "function does not exist" failure (SQLSTATE
// 42883). Prisma surfaces this as a P2010 raw-query failure; under the driver
// adapter (Prisma 7) the SQLSTATE is nested in
// `meta.driverAdapterError.cause.originalCode`.
function isUndefinedFunction(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  const meta = error.meta as
    | {
        driverAdapterError?: { cause?: { code?: string; originalCode?: string } };
      }
    | undefined;
  const cause = meta?.driverAdapterError?.cause;
  return cause?.originalCode === "42883" || cause?.code === "42883";
}

// Lists organization ids for a per-org sweep. The primary path is the
// SECURITY DEFINER function (works under any RLS mode); before tenancy:provision
// has run (dev, single-URL mode, TENANCY_RLS=off) it falls back to the distinct
// organizationIds already backfilled onto Program — safe because RLS policies are
// only installed under `enforce`, which the boot guard gates on provision.
//
// The fallback is deliberately narrow: it runs only under `off` AND when the
// failure is specifically "function does not exist". Any other error — and any
// failure under audit/enforce — propagates rather than being swallowed into an
// empty (but "successful") sweep.
export async function listOrganizationIds(db: OrgLookupDb = prisma): Promise<string[]> {
  let ids: string[];
  try {
    const rows = await db.$queryRawUnsafe<{ id: string }[]>(
      `SELECT x AS "id" FROM public.${LIST_ORGS_FUNCTION}() AS f(x)`,
    );
    ids = rows.map((row) => row.id);
  } catch (error) {
    if (resolveTenantRlsMode() !== "off" || !isUndefinedFunction(error)) {
      throw error;
    }
    const rows = await db.$queryRawUnsafe<{ id: string }[]>(
      `SELECT DISTINCT "organizationId" AS "id" FROM "Program" WHERE "organizationId" IS NOT NULL`,
    );
    ids = rows.map((row) => row.id);
  }

  // An empty org list is only legitimate when there are no programs at all. If
  // programs exist but no orgs resolved, the org resolver or tenancy backfill is
  // broken — fail visibly instead of reporting a successful sweep that processed
  // nothing.
  if (ids.length === 0) {
    const programRows = await db.$queryRawUnsafe<{ n: number }[]>(
      `SELECT COUNT(*)::int AS "n" FROM "Program"`,
    );
    if ((programRows[0]?.n ?? 0) > 0) {
      const message =
        "listOrganizationIds returned no organizations while programs exist — " +
        "the org resolver or tenancy backfill is not provisioned; refusing to run " +
        "a sweep that would process nothing";
      getBusinessMetrics().sweepOrgFailureTotal.inc({ organization_id: "<none>" });
      console.error(`[Tenancy] ${message}`);
      throw new Error(message);
    }
  }

  return ids;
}

// Runs `fn` once per organization inside its own tenant context, isolating one
// org's failure from the others. A thrown error is logged with its
// `organizationId` and counted in the per-org metric, then the loop continues.
export async function forEachOrganization(
  fn: (organizationId: string) => Promise<void>,
  db: OrgLookupDb = prisma,
): Promise<OrgSweepSummary> {
  const ids = await listOrganizationIds(db);
  const failed: OrgSweepFailure[] = [];
  for (const organizationId of ids) {
    try {
      await runWithTenant({ organizationId }, () => fn(organizationId));
    } catch (error) {
      failed.push({ organizationId, error });
      getBusinessMetrics().sweepOrgFailureTotal.inc({ organization_id: organizationId });
      console.error(
        `[Tenancy] sweep for organization ${organizationId} failed:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return { processed: ids.length - failed.length, failed };
}

// Program ids whose organizationId is still NULL. These are invisible to
// `listOrganizationIds` (which only returns org ids) and would otherwise be
// silently skipped by a per-org sweep.
export async function listLegacyProgramIds(db: OrgLookupDb = prisma): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT id FROM "Program" WHERE "organizationId" IS NULL`,
  );
  return rows.map((row) => row.id);
}

// Runs `fn` once per program whose organizationId is still NULL (pre-backfill).
// Under `off` these form the legacy group and are processed exactly as before
// PR 11 — no tenant context — with a warning + metric per program. Under
// `audit`/`enforce` they cannot be tenant-scoped, so the sweep fails loudly
// naming each programId rather than silently skipping them.
export async function forEachLegacyProgram(
  fn: (programId: string) => Promise<void>,
  db: OrgLookupDb = prisma,
): Promise<{ processed: number }> {
  const ids = await listLegacyProgramIds(db);
  if (ids.length === 0) return { processed: 0 };

  if (resolveTenantRlsMode() !== "off") {
    throw new Error(
      `Refusing to sweep ${String(ids.length)} program(s) without organizationId under ` +
        `TENANCY_RLS=${resolveTenantRlsMode()}: ${ids.join(", ")}. Run tenancy:backfill first.`,
    );
  }

  for (const programId of ids) {
    getBusinessMetrics().sweepLegacyProgramTotal.inc({ program_id: programId });
    console.warn(`[Tenancy] program ${programId} has no organizationId; processing as legacy`);
    await fn(programId);
  }
  return { processed: ids.length };
}

// Resolves the owning organization for a notification id (legacy job drain).
export async function resolveNotificationOrganizationId(
  notificationId: string,
  db: OrgLookupDb = prisma,
): Promise<string> {
  const rows = await db.$queryRawUnsafe<{ organizationId: string | null }[]>(
    `SELECT public.${ORG_FOR_NOTIFICATION_FUNCTION}($1) AS "organizationId"`,
    notificationId,
  );
  const organizationId = rows[0]?.organizationId;
  if (!organizationId) {
    throw new Error(`Notification "${notificationId}" has no organizationId`);
  }
  return organizationId;
}

// Resolves the owning organization for a gift-card batch id (legacy job drain).
export async function resolveGiftCardBatchOrganizationId(
  batchId: string,
  db: OrgLookupDb = prisma,
): Promise<string> {
  const rows = await db.$queryRawUnsafe<{ organizationId: string | null }[]>(
    `SELECT public.${ORG_FOR_GIFTCARD_BATCH_FUNCTION}($1) AS "organizationId"`,
    batchId,
  );
  const organizationId = rows[0]?.organizationId;
  if (!organizationId) {
    throw new Error(`GiftCardBatch "${batchId}" has no organizationId`);
  }
  return organizationId;
}

// Runs `fn` inside a tenant context for a job that targets a single tenant row.
// New jobs carry `organizationId`; legacy jobs (enqueued before PR 11) do not, so
// under `audit`/`enforce` the org is resolved via a SECURITY DEFINER resolver.
// Under `off` there is no tenant context to establish, so legacy jobs run as-is.
export async function withOrganizationContext<T>(
  organizationId: string | undefined,
  resolve: () => Promise<string>,
  fn: () => Promise<T>,
): Promise<T> {
  if (organizationId) {
    return (await runWithTenant({ organizationId }, fn)) as T;
  }
  if (resolveTenantRlsMode() === "off") {
    return fn();
  }
  const resolved = await resolve();
  return (await runWithTenant({ organizationId: resolved }, fn)) as T;
}
