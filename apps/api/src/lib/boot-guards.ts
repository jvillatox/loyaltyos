import { MIN_MASTER_KEY_LENGTH } from "@loyaltyos/coalition";
import type { PrismaClient } from "@loyaltyos/db";
import type { TenantRlsMode } from "@loyaltyos/tenancy";
import { resolveTenantRlsMode } from "@loyaltyos/tenancy";

import { prisma } from "../db.js";
import { adminAuthMode } from "./auth/admin-lucia.js";
import { hashToken } from "./personal-access-token.js";
import { assertNoOrphanTenantRows, countOrphanPrograms } from "./provision-db-roles.js";

export const DEFAULT_DEV_API_KEY = "dev-key";

// Boot-time guard: in production, refuse to start while the master encryption key
// is missing or too short. Coalition credentials are encrypted with this key, so a
// weak or absent key means they cannot be decrypted (or were encrypted with the
// publicly-known development fallback).
export function assertMasterKeyConfigured(): void {
  if (process.env.NODE_ENV !== "production") return;

  const key = process.env.KMS_MASTER_KEY;
  if (!key || key.length < MIN_MASTER_KEY_LENGTH) {
    throw new Error(
      `Refusing to start in production: KMS_MASTER_KEY is ${
        key ? `too short (${String(key.length)} characters)` : "not set"
      }. ` +
        `Set KMS_MASTER_KEY to at least ${String(MIN_MASTER_KEY_LENGTH)} characters. ` +
        "If coalition credentials were encrypted with the development fallback key, run " +
        "`pnpm --filter @loyaltyos/api coalition:reencrypt --from-key <old-key>` to migrate them.",
    );
  }
}

// Boot-time guard: in production, refuse to start while the seeded "dev-key"
// API key is still active. The admin UI now authenticates exclusively with the
// session cookie, and a well-known SERVER-scope key is an obvious target.
export async function assertNoDefaultApiKey(
  db: Pick<PrismaClient, "apiKey"> = prisma,
): Promise<void> {
  if (process.env.NODE_ENV !== "production") {
    return;
  }

  const existing = await db.apiKey.findFirst({
    where: { keyHash: hashToken(DEFAULT_DEV_API_KEY), isActive: true },
  });

  if (existing) {
    throw new Error(
      `Refusing to start in production: the API key "${DEFAULT_DEV_API_KEY}" is still active. ` +
        "Delete or rotate it before deploying — this key is only intended for local development.",
    );
  }
}

export type { TenantRlsMode };
export { resolveTenantRlsMode };

export interface DbRoleInfo {
  isSuperuser: boolean;
  bypassesRls: boolean;
}

// Pure decision for the tenancy DB-role boot guard. Under `audit`/`enforce` the
// runtime must never connect as a superuser or a BYPASSRLS role — either would
// silently bypass row-level security. Under `off` the guard only warns.
export function evaluateDbRoleGuard(
  mode: TenantRlsMode,
  role: DbRoleInfo,
): { blocked: boolean; reason?: string } {
  if (mode === "off") return { blocked: false };

  if (role.isSuperuser || role.bypassesRls) {
    const kind = role.isSuperuser ? "superuser" : "role with BYPASSRLS";
    return {
      blocked: true,
      reason:
        `Refusing to start: TENANCY_RLS=${mode} but DATABASE_URL connects as a ${kind} ` +
        `role. Use the least-privileged "loyaltyos_app" role for DATABASE_URL and the ` +
        "owner role for MIGRATION_DATABASE_URL.",
    };
  }

  return { blocked: false };
}

// Boot-time guard: refuses to start under `audit`/`enforce` when the connection
// role can bypass RLS. Resolves current_user via pg_roles (superusers and
// BYPASSRLS roles are not listed by name, so we query the attribute flags).
export async function assertTenantDbRole(
  db: Pick<PrismaClient, "$queryRawUnsafe"> = prisma,
): Promise<void> {
  const mode = resolveTenantRlsMode();

  if (mode === "off") {
    console.warn("[tenancy] TENANCY_RLS=off; row-level security is not enforced.");
    return;
  }

  const rows = await db.$queryRawUnsafe<{ rolsuper: boolean; rolbypassrls: boolean }[]>(
    `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
  );
  const roleInfo = rows[0] ?? { rolsuper: false, rolbypassrls: false };

  const result = evaluateDbRoleGuard(mode, {
    isSuperuser: roleInfo.rolsuper,
    bypassesRls: roleInfo.rolbypassrls,
  });

  if (result.blocked) {
    throw new Error(result.reason);
  }
}

// Boot-time safety net for the user-mode admin auth (PR 7). In `user` mode login
// and session resolution read `User` + `OrganizationMembership`, so an install
// whose AdminUsers were never mirrored (e.g. the tenancy migration did not run)
// would otherwise 401 every admin with no clear signal. Refuse to start instead
// and point at the fix. Skips in `legacy` mode, where AdminUser stays the source
// of truth, and on an empty database (no admins/programs) so a fresh install can
// seed normally.
export async function assertTenancyAdminAuthReady(
  db: Pick<
    PrismaClient,
    "adminUser" | "user" | "organizationMembership" | "$queryRawUnsafe"
  > = prisma,
): Promise<void> {
  if (adminAuthMode() !== "user") {
    return;
  }

  const activeAdmins = await db.adminUser.findMany({
    where: { isActive: true },
    select: { email: true },
  });

  const problems: string[] = [];
  for (const admin of activeAdmins) {
    const user = await db.user.findUnique({
      where: { email: admin.email },
      select: { id: true },
    });
    if (!user) {
      problems.push(`AdminUser "${admin.email}" has no mirrored User`);
      continue;
    }
    const membership = await db.organizationMembership.findFirst({
      where: { userId: user.id, status: "ACTIVE" },
    });
    if (!membership) {
      problems.push(`User "${admin.email}" has no ACTIVE membership`);
    }
  }

  const orphanPrograms = await countOrphanPrograms(db);
  if (orphanPrograms > 0) {
    problems.push(`${String(orphanPrograms)} Program(s) have no organizationId`);
  }

  if (problems.length > 0) {
    throw new Error(
      `Refusing to start in TENANCY_ADMIN_AUTH=user mode: ${problems.join("; ")}. ` +
        `Run "pnpm --filter @loyaltyos/api tenancy:backfill-users" to mirror AdminUsers ` +
        `(and "pnpm --filter @loyaltyos/api tenancy:backfill" to backfill Program ` +
        `organizationId), or set TENANCY_ADMIN_AUTH=legacy to restore the AdminUser flow.`,
    );
  }
}

// Boot-time guard: under `enforce`, refuse to start while any RLS-policy table
// still has rows with a NULL organizationId. Those rows are invisible to RLS (the
// org-isolation predicate is NULL for a NULL column) and would be silently dropped,
// so the only safe state is a fully-backfilled database. Read via the SECURITY
// DEFINER `app_list_orphan_table_counts()` function (installed by
// `tenancy:provision`) so the least-privileged app role can count rows RLS hides.
// No-op under `off`/`audit` (policies are not installed there).
export async function assertTenantBackfillComplete(
  db: Pick<PrismaClient, "$queryRawUnsafe"> = prisma,
): Promise<void> {
  if (resolveTenantRlsMode() !== "enforce") {
    return;
  }
  await assertNoOrphanTenantRows(db, "start under TENANCY_RLS=enforce");
}
