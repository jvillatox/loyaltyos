import { Prisma, type PrismaClient } from "@loyaltyos/db";
import { resolveTenantRlsMode } from "@loyaltyos/tenancy";

import { TENANT_TABLES } from "./provision-rls-policies.js";

export const APP_ROLE = "loyaltyos_app";
export const LIST_ORGS_FUNCTION = "app_list_organization_ids";
export const ORG_FOR_PROGRAM_FUNCTION = "app_org_for_program";
export const ORG_FOR_NOTIFICATION_FUNCTION = "app_org_for_notification";
export const ORG_FOR_GIFTCARD_BATCH_FUNCTION = "app_org_for_giftcard_batch";
export const COUNT_PROGRAMS_FUNCTION = "app_count_programs";
export const COUNT_ORPHAN_PROGRAMS_FUNCTION = "app_count_orphan_programs";
export const LIST_LEGACY_PROGRAM_IDS_FUNCTION = "app_list_legacy_program_ids";
export const ORPHAN_TABLE_COUNTS_FUNCTION = "app_list_orphan_table_counts";
export const FANOUT_MIGRATION_FINISHED_AT_FUNCTION = "app_fanout_migration_finished_at";
// The migration that introduced Event.fanoutCompletedAt. The fan-out recovery
// sweep must only consider events created after this migration ran: rows created
// before it have NULL fanoutCompletedAt but were already fanned out by the
// pre-migration fire-and-forget path, so re-enqueueing them would re-send every
// historical notification. Used both by the SECURITY DEFINER resolver below and
// by the off-mode fallback (which reads _prisma_migrations directly).
export const FANOUT_MIGRATION_NAME = "20261210000000_add_event_fanout_completed_at";

export type ProvisionDb = Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">;

// Minimal raw-query surface used by the SECURITY DEFINER helpers below. The
// extended `prisma` client satisfies it; `$queryRawUnsafe` bypasses the tenancy
// extension so these functions run without a tenant context.
export interface OrgResolverDb {
  $queryRawUnsafe: <T = unknown>(query: string, ...values: unknown[]) => Promise<T>;
}

// True when `error` is the Postgres "function does not exist" failure (SQLSTATE
// 42883). Prisma surfaces this as a P2010 raw-query failure; under the driver
// adapter (Prisma 7) the SQLSTATE is nested in
// `meta.driverAdapterError.cause.originalCode`.
export function isUndefinedFunction(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  const meta = error.meta as
    | {
        driverAdapterError?: { cause?: { code?: string; originalCode?: string } };
      }
    | undefined;
  const cause = meta?.driverAdapterError?.cause;
  return cause?.originalCode === "42883" || cause?.code === "42883";
}

// Quotes a role password as a dollar-quoted string literal with a tag that is
// guaranteed not to appear in the password. Unlike '…' quoting, this is safe for
// any content (single quotes, `$$`, backslashes, newlines) without escaping.
export function quotePassword(password: string): string {
  const tag = "loyaltyos_pw";
  let suffix = "";
  while (password.includes(`${tag}${suffix}`)) {
    suffix += "_";
  }
  const finalTag = `${tag}${suffix}`;
  return `$${finalTag}$${password}$${finalTag}$`;
}

// Strips secrets (and any URL userinfo) from a message before it is logged.
export function redactSecrets(message: string, secrets: readonly string[]): string {
  let out = message;
  for (const secret of secrets) {
    if (secret) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  // Safety net for credentialed URLs that were not in the explicit secret list
  // (e.g. Prisma's own connection error). Matches scheme://user:pass@.
  out = out.replace(/(:\/\/)[^/@\s]+@/g, "$1[REDACTED]@");
  return out;
}

async function execRaw(db: ProvisionDb, sql: string, secrets: readonly string[]): Promise<void> {
  try {
    await db.$executeRawUnsafe(sql);
  } catch (error) {
    throw new Error(redactSecrets((error as Error).message, secrets));
  }
}

// Idempotent tenancy role provisioning (docs/design/tenancy.md §2.3).
//
// Creates the least-privileged runtime role `loyaltyos_app` (LOGIN NOSUPERUSER
// NOBYPASSRLS), grants it DML on current tables plus ALTER DEFAULT PRIVILEGES,
// and installs a SECURITY DEFINER `app_list_organization_ids()` function owned by
// the migration owner so worker sweeps can list organizations without any
// BYPASSRLS runtime role. Role existence is checked here (in TypeScript), never
// in a `DO $$` block, so the password is only ever embedded via a safely
// dollar-quoted literal. The owner role must have CREATEROLE.
export async function provisionRoles(db: ProvisionDb, appPassword: string): Promise<void> {
  const secrets = [appPassword];
  const quotedPassword = quotePassword(appPassword);

  const existsRows = await db.$queryRawUnsafe<{ exists: boolean }[]>(
    `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') AS "exists"`,
  );
  const exists = existsRows[0]?.exists ?? false;
  const action = exists ? "ALTER ROLE" : "CREATE ROLE";

  await execRaw(
    db,
    `${action} ${APP_ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${quotedPassword}`,
    secrets,
  );

  await execRaw(db, `GRANT USAGE ON SCHEMA public TO ${APP_ROLE};`, secrets);
  await execRaw(
    db,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE};`,
    secrets,
  );
  await execRaw(
    db,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE};`,
    secrets,
  );

  // The app role must never be able to forge or corrupt migration history.
  await execRaw(
    db,
    `DO $$
    BEGIN
      IF EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tablename = '_prisma_migrations') THEN
        REVOKE ALL ON TABLE public."_prisma_migrations" FROM ${APP_ROLE};
      END IF;
    END
    $$;`,
    secrets,
  );

  // Tables/sequences created by future migrations (run as this same owner role)
  // inherit these grants automatically.
  await execRaw(
    db,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_ROLE};`,
    secrets,
  );
  await execRaw(
    db,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${APP_ROLE};`,
    secrets,
  );

  await installOrgResolvers(db, APP_ROLE);
}

// Installs the SECURITY DEFINER org resolvers (list orgs + map a tenant row back
// to its organization) and grants EXECUTE to `appRole`. Each function runs as its
// owner (which owns the tables) and returns only ids, so the least-privileged
// app role can enumerate/route orgs without BYPASSRLS. `appRole` is parameterized
// so tests can install against a scratch role; production uses `loyaltyos_app`.
export async function installOrgResolvers(
  db: ProvisionDb,
  appRole: string = APP_ROLE,
): Promise<void> {
  // Lists organization ids for worker sweeps. plpgsql keeps the body from being
  // validated against "Organization" until the table exists (created by a later
  // PR).
  await db.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION public.${LIST_ORGS_FUNCTION}()
RETURNS SETOF text
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $fn$
BEGIN
  RETURN QUERY SELECT id FROM public."Organization" ORDER BY id;
END
$fn$;`,
  );
  await db.$executeRawUnsafe(
    `REVOKE EXECUTE ON FUNCTION public.${LIST_ORGS_FUNCTION}() FROM PUBLIC;`,
  );
  await db.$executeRawUnsafe(
    `GRANT EXECUTE ON FUNCTION public.${LIST_ORGS_FUNCTION}() TO ${appRole};`,
  );

  // Resolves the owning organization for a program id (sql keeps the body from
  // being validated against "Program" until the table exists).
  await db.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION public.${ORG_FOR_PROGRAM_FUNCTION}(p_program_id text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT "organizationId" FROM public."Program" WHERE "id" = p_program_id
$fn$;`,
  );
  await db.$executeRawUnsafe(
    `REVOKE EXECUTE ON FUNCTION public.${ORG_FOR_PROGRAM_FUNCTION}(text) FROM PUBLIC;`,
  );
  await db.$executeRawUnsafe(
    `GRANT EXECUTE ON FUNCTION public.${ORG_FOR_PROGRAM_FUNCTION}(text) TO ${appRole};`,
  );

  // Resolves the owning organization for a notification id (legacy job drain).
  // A pre-backfill row has a NULL organizationId, so fall back to the member's
  // program via app_org_for_program (which itself reads Program.organizationId).
  await db.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION public.${ORG_FOR_NOTIFICATION_FUNCTION}(p_notification_id text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT COALESCE(n."organizationId", public.${ORG_FOR_PROGRAM_FUNCTION}(m."programId"))
  FROM public."Notification" n
  LEFT JOIN public."Member" m ON m."id" = n."memberId"
  WHERE n."id" = p_notification_id
$fn$;`,
  );
  await db.$executeRawUnsafe(
    `REVOKE EXECUTE ON FUNCTION public.${ORG_FOR_NOTIFICATION_FUNCTION}(text) FROM PUBLIC;`,
  );
  await db.$executeRawUnsafe(
    `GRANT EXECUTE ON FUNCTION public.${ORG_FOR_NOTIFICATION_FUNCTION}(text) TO ${appRole};`,
  );

  // Resolves the owning organization for a gift-card batch id (legacy job drain).
  // A pre-backfill batch has a NULL organizationId, so fall back to its program.
  await db.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION public.${ORG_FOR_GIFTCARD_BATCH_FUNCTION}(p_batch_id text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT COALESCE(b."organizationId", public.${ORG_FOR_PROGRAM_FUNCTION}(b."programId"))
  FROM public."GiftCardBatch" b
  WHERE b."id" = p_batch_id
$fn$;`,
  );
  await db.$executeRawUnsafe(
    `REVOKE EXECUTE ON FUNCTION public.${ORG_FOR_GIFTCARD_BATCH_FUNCTION}(text) FROM PUBLIC;`,
  );
  await db.$executeRawUnsafe(
    `GRANT EXECUTE ON FUNCTION public.${ORG_FOR_GIFTCARD_BATCH_FUNCTION}(text) TO ${appRole};`,
  );

  // Counts all programs regardless of tenant context. SECURITY DEFINER runs as
  // the owner (which owns "Program" and bypasses RLS) so boot guards and the
  // org-sweep empty-check can detect programs the least-privileged role cannot
  // see under `enforce`.
  await db.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION public.${COUNT_PROGRAMS_FUNCTION}()
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT COUNT(*)::int FROM public."Program"
$fn$;`,
  );
  await db.$executeRawUnsafe(
    `REVOKE EXECUTE ON FUNCTION public.${COUNT_PROGRAMS_FUNCTION}() FROM PUBLIC;`,
  );
  await db.$executeRawUnsafe(
    `GRANT EXECUTE ON FUNCTION public.${COUNT_PROGRAMS_FUNCTION}() TO ${appRole};`,
  );

  // Counts programs whose organizationId is still NULL (pre-backfill orphans).
  // These rows are invisible to RLS, so only the owner can count them.
  await db.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION public.${COUNT_ORPHAN_PROGRAMS_FUNCTION}()
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT COUNT(*)::int FROM public."Program" WHERE "organizationId" IS NULL
$fn$;`,
  );
  await db.$executeRawUnsafe(
    `REVOKE EXECUTE ON FUNCTION public.${COUNT_ORPHAN_PROGRAMS_FUNCTION}() FROM PUBLIC;`,
  );
  await db.$executeRawUnsafe(
    `GRANT EXECUTE ON FUNCTION public.${COUNT_ORPHAN_PROGRAMS_FUNCTION}() TO ${appRole};`,
  );

  // Lists ids of programs whose organizationId is still NULL (pre-backfill).
  await db.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION public.${LIST_LEGACY_PROGRAM_IDS_FUNCTION}()
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT id FROM public."Program" WHERE "organizationId" IS NULL ORDER BY id
$fn$;`,
  );
  await db.$executeRawUnsafe(
    `REVOKE EXECUTE ON FUNCTION public.${LIST_LEGACY_PROGRAM_IDS_FUNCTION}() FROM PUBLIC;`,
  );
  await db.$executeRawUnsafe(
    `GRANT EXECUTE ON FUNCTION public.${LIST_LEGACY_PROGRAM_IDS_FUNCTION}() TO ${appRole};`,
  );

  // Per-table counts of rows whose organizationId is still NULL, read as the owner
  // so the app role can detect pre-backfill orphans that RLS would otherwise hide
  // under `enforce`. Only tables with at least one orphan row are returned (the
  // `null_count > 0` filter keeps the result small and the boot guard fast).
  const orphanUnion = TENANT_TABLES.map(
    (table) =>
      `    SELECT '${table}'::text AS table_name, COUNT(*)::int AS null_count FROM public."${table}" WHERE "organizationId" IS NULL`,
  ).join("\n    UNION ALL\n");
  await db.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION public.${ORPHAN_TABLE_COUNTS_FUNCTION}()
RETURNS TABLE (table_name text, null_count integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT orphan_counts.table_name, orphan_counts.null_count
  FROM (
${orphanUnion}
  ) AS orphan_counts
  WHERE orphan_counts.null_count > 0
  ORDER BY orphan_counts.table_name
$fn$;`,
  );
  await db.$executeRawUnsafe(
    `REVOKE EXECUTE ON FUNCTION public.${ORPHAN_TABLE_COUNTS_FUNCTION}() FROM PUBLIC;`,
  );
  await db.$executeRawUnsafe(
    `GRANT EXECUTE ON FUNCTION public.${ORPHAN_TABLE_COUNTS_FUNCTION}() TO ${appRole};`,
  );

  // The finished_at timestamp of the fan-out completion migration, read as the
  // owner. The app role has REVOKE ALL on _prisma_migrations (it must never
  // forge or corrupt migration history), so the fan-out recovery sweep reads this
  // timestamp through a SECURITY DEFINER function instead of querying the table
  // directly (docs/design/tenancy.md §6 — the sweep lower bound).
  await db.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION public.${FANOUT_MIGRATION_FINISHED_AT_FUNCTION}()
RETURNS timestamp
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT "finished_at" FROM public."_prisma_migrations"
  WHERE "migration_name" = '${FANOUT_MIGRATION_NAME}'
$fn$;`,
  );
  await db.$executeRawUnsafe(
    `REVOKE EXECUTE ON FUNCTION public.${FANOUT_MIGRATION_FINISHED_AT_FUNCTION}() FROM PUBLIC;`,
  );
  await db.$executeRawUnsafe(
    `GRANT EXECUTE ON FUNCTION public.${FANOUT_MIGRATION_FINISHED_AT_FUNCTION}() TO ${appRole};`,
  );
}

// Total program count, read via the SECURITY DEFINER function so it is correct
// under `enforce` (where RLS hides tenant rows from the app role). Before
// `tenancy:provision` has run (dev, single-URL, TENANCY_RLS=off) the function may
// not exist, so fall back to a direct count — safe because RLS policies are only
// installed under `enforce`.
export async function countPrograms(db: OrgResolverDb): Promise<number> {
  try {
    const rows = await db.$queryRawUnsafe<{ n: number }[]>(
      `SELECT public.${COUNT_PROGRAMS_FUNCTION}() AS "n"`,
    );
    return rows[0]?.n ?? 0;
  } catch (error) {
    if (resolveTenantRlsMode() !== "off" || !isUndefinedFunction(error)) {
      throw error;
    }
    const rows = await db.$queryRawUnsafe<{ n: number }[]>(
      `SELECT COUNT(*)::int AS "n" FROM "Program"`,
    );
    return rows[0]?.n ?? 0;
  }
}

// Count of programs whose organizationId is still NULL, read via the
// SECURITY DEFINER function (the only way to see pre-backfill orphans under
// `enforce`). Falls back to a direct count only under `off` when the function is
// not yet provisioned.
export async function countOrphanPrograms(db: OrgResolverDb): Promise<number> {
  try {
    const rows = await db.$queryRawUnsafe<{ n: number }[]>(
      `SELECT public.${COUNT_ORPHAN_PROGRAMS_FUNCTION}() AS "n"`,
    );
    return rows[0]?.n ?? 0;
  } catch (error) {
    if (resolveTenantRlsMode() !== "off" || !isUndefinedFunction(error)) {
      throw error;
    }
    const rows = await db.$queryRawUnsafe<{ n: number }[]>(
      `SELECT COUNT(*)::int AS "n" FROM "Program" WHERE "organizationId" IS NULL`,
    );
    return rows[0]?.n ?? 0;
  }
}

export interface OrphanTableCount {
  tableName: string;
  nullCount: number;
}

// Per-table counts of rows whose organizationId is still NULL, read via the
// SECURITY DEFINER function so the app role can see pre-backfill orphans that RLS
// would hide. Returns only tables with at least one orphan row.
export async function listOrphanTableCounts(db: OrgResolverDb): Promise<OrphanTableCount[]> {
  const rows = await db.$queryRawUnsafe<{ table_name: string; null_count: number }[]>(
    `SELECT * FROM public.${ORPHAN_TABLE_COUNTS_FUNCTION}()`,
  );
  return rows.map((row) => ({ tableName: row.table_name, nullCount: row.null_count }));
}

// Refuses to proceed while any RLS-policy table still has rows with a NULL
// organizationId. Under TENANCY_RLS=enforce those rows are invisible to RLS and
// would be silently dropped. Used at provision time (before policies install) and
// at API boot (to catch NULLs that appear after provisioning).
export async function assertNoOrphanTenantRows(db: OrgResolverDb, action: string): Promise<void> {
  const orphans = await listOrphanTableCounts(db);
  if (orphans.length === 0) return;
  const details = orphans.map((o) => `${o.tableName} (${String(o.nullCount)})`).join(", ");
  throw new Error(
    `Refusing to ${action}: ${String(orphans.length)} table(s) still have rows with a NULL organizationId — ${details}. ` +
      "Under TENANCY_RLS=enforce these rows are invisible to RLS and would be silently dropped. " +
      'Run "pnpm --filter @loyaltyos/api tenancy:backfill" to backfill organizationId, then retry.',
  );
}

// Caches the fan-out migration finished_at per connection. The sweep reads it
// once per client (not once per 2-minute sweep) — the value cannot change after
// the migration commits. A WeakMap keeps the cache correct across tests that
// point different injected clients at different scratch databases.
const fanoutMigrationFinishedAtCache = new WeakMap<object, Date | null>();

// The finished_at of the `add_event_fanout_completed_at` migration, or null when
// it is unknown (not yet applied, or currently running). Read via the SECURITY
// DEFINER resolver so the least-privileged app role can obtain it under
// `enforce`; before `tenancy:provision` has run (dev, single-URL, `off` mode) the
// resolver does not exist, so fall back to a direct read — safe because in `off`
// mode the connection owns the tables.
export async function getFanoutMigrationFinishedAt(db: OrgResolverDb): Promise<Date | null> {
  const cached = fanoutMigrationFinishedAtCache.get(db);
  if (cached !== undefined) return cached;

  let finishedAt: Date | null;
  try {
    const rows = await db.$queryRawUnsafe<{ finished_at: Date | null }[]>(
      `SELECT public.${FANOUT_MIGRATION_FINISHED_AT_FUNCTION}() AS "finished_at"`,
    );
    finishedAt = rows[0]?.finished_at ?? null;
  } catch (error) {
    if (resolveTenantRlsMode() !== "off" || !isUndefinedFunction(error)) {
      throw error;
    }
    const rows = await db.$queryRawUnsafe<{ finished_at: Date | null }[]>(
      `SELECT "finished_at" FROM public."_prisma_migrations" WHERE "migration_name" = '${FANOUT_MIGRATION_NAME}'`,
    );
    finishedAt = rows[0]?.finished_at ?? null;
  }

  fanoutMigrationFinishedAtCache.set(db, finishedAt);
  return finishedAt;
}
