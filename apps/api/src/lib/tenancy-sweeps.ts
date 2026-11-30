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

// Lists organization ids for a per-org sweep. The primary path is the
// SECURITY DEFINER function (works under any RLS mode); before tenancy:provision
// has run (dev, single-URL mode, TENANCY_RLS=off) it falls back to the distinct
// organizationIds already backfilled onto Program — safe because RLS policies are
// only installed under `enforce`, which the boot guard gates on provision.
export async function listOrganizationIds(db: OrgLookupDb = prisma): Promise<string[]> {
  try {
    const rows = await db.$queryRawUnsafe<{ id: string }[]>(
      `SELECT x AS "id" FROM public.${LIST_ORGS_FUNCTION}() AS f(x)`,
    );
    return rows.map((row) => row.id);
  } catch {
    try {
      const rows = await db.$queryRawUnsafe<{ id: string }[]>(
        `SELECT DISTINCT "organizationId" AS "id" FROM "Program" WHERE "organizationId" IS NOT NULL`,
      );
      return rows.map((row) => row.id);
    } catch {
      return [];
    }
  }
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
