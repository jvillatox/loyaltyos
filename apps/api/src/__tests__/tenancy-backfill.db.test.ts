// Proves the backfill-completeness guards (docs/design/tenancy.md §4 step 2,
// PR 15). The SECURITY DEFINER app_list_orphan_table_counts() runs as the owner,
// so under `enforce` it can count NULL-organizationId rows that RLS would hide
// from the least-privileged app role. Both the provision script and the boot
// guard route through assertNoOrphanTenantRows, which reads via that function.
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createPrismaClient, type PrismaClient } from "@loyaltyos/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assertNoOrphanTenantRows, installOrgResolvers } from "../lib/provision-db-roles.js";
import { enableRlsPolicies } from "../lib/provision-rls-policies.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (process.env.CI === "true" && !databaseUrl) {
  throw new Error(
    "TEST_DATABASE_URL is required in CI (tenancy backfill tests must not be skipped)",
  );
}

const SCRATCH_DB = "loyaltyos_test_backfill";
const APP_ROLE_NAME = "tenancy_backfill_app";
const APP_ROLE_PASSWORD = "tenancy_backfill_app_pw";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..", "..", "..");
const configPath = join(repoRoot, "apps", "api", "prisma.config.ts");
const prismaBin = join(repoRoot, "apps", "api", "node_modules", ".bin", "prisma");

function scratchUrl(): string {
  const url = new URL(databaseUrl!);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
}

function appRoleUrl(): string {
  const base = new URL(scratchUrl());
  return `${base.protocol}//${APP_ROLE_NAME}:${encodeURIComponent(APP_ROLE_PASSWORD)}@${base.host}${base.pathname}${base.search}`;
}

describe.skipIf(!databaseUrl)("tenancy backfill completeness guards (PostgreSQL)", () => {
  let adminPrisma: PrismaClient;
  let owner: PrismaClient;
  let appPrisma: PrismaClient;

  const suffix = Date.now().toString();
  const ORG = "org_default";
  const PROG = `prog_backfill_${suffix}`;
  const MEMBER_OK = `m_backfill_ok_${suffix}`;
  const MEMBER_ORPHAN = `m_backfill_orphan_${suffix}`;

  beforeAll(async () => {
    adminPrisma = createPrismaClient({ connectionString: databaseUrl });
    await adminPrisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
    await adminPrisma
      .$executeRawUnsafe(`DROP ROLE IF EXISTS ${APP_ROLE_NAME}`)
      .catch(() => undefined);
    await adminPrisma.$executeRawUnsafe(`CREATE DATABASE "${SCRATCH_DB}"`);

    execSync(`"${prismaBin}" migrate deploy --config "${configPath}"`, {
      env: { ...process.env, DATABASE_URL: scratchUrl() },
      stdio: "pipe",
    });

    owner = createPrismaClient({ connectionString: scratchUrl() });

    await owner.$executeRawUnsafe(
      `CREATE ROLE ${APP_ROLE_NAME} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${APP_ROLE_PASSWORD}'`,
    );
    await owner.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE_NAME}`);
    await owner.$executeRawUnsafe(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE_NAME}`,
    );
    await owner.$executeRawUnsafe(
      `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE_NAME}`,
    );

    // Seed an org + program and two members: one backfilled, one pre-backfill
    // orphan (organizationId NULL). The NULL member is exactly the state the
    // guards must refuse.
    await owner.organization.upsert({
      where: { id: ORG },
      create: { id: ORG, name: "Default" },
      update: { name: "Default" },
    });
    await owner.program.create({ data: { id: PROG, name: "Prog", organizationId: ORG } });
    await owner.member.create({
      data: { id: MEMBER_OK, programId: PROG, organizationId: ORG },
    });
    await owner.member.create({
      data: { id: MEMBER_ORPHAN, programId: PROG, organizationId: null },
    });

    // Install the SECURITY DEFINER resolvers (grant EXECUTE to the app role) and
    // the RLS policies.
    await installOrgResolvers(owner, APP_ROLE_NAME);
    await enableRlsPolicies(owner);

    appPrisma = createPrismaClient({ connectionString: appRoleUrl() });
  }, 60_000);

  afterAll(async () => {
    await appPrisma?.$disconnect();
    await owner?.$disconnect();
    await adminPrisma
      ?.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`)
      .catch(() => undefined);
    await adminPrisma
      ?.$executeRawUnsafe(`DROP ROLE IF EXISTS ${APP_ROLE_NAME}`)
      .catch(() => undefined);
    await adminPrisma?.$disconnect();
  }, 60_000);

  it("sees NULL-org rows through the SECURITY DEFINER function, not direct SQL", async () => {
    // A direct count as the app role under RLS returns zero: the orphan's NULL
    // organizationId makes the org-isolation predicate NULL, so the row is hidden.
    const hidden = await appPrisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT COUNT(*)::int AS n FROM "Member" WHERE "organizationId" IS NULL`,
    );
    expect(hidden[0]?.n).toBe(0);

    // The SECURITY DEFINER function runs as the owner and counts it anyway.
    const visible = await appPrisma.$queryRawUnsafe<{ table_name: string; null_count: number }[]>(
      `SELECT * FROM public.app_list_orphan_table_counts()`,
    );
    expect(visible).toContainEqual({ table_name: "Member", null_count: 1 });
  });

  it("assertNoOrphanTenantRows rejects naming the offending table and count", async () => {
    await expect(
      assertNoOrphanTenantRows(appPrisma, "provision TENANCY_RLS=enforce"),
    ).rejects.toThrow(/Member \(1\)/);
  });

  it("resolves once every NULL row is backfilled", async () => {
    await owner.member.update({
      where: { id: MEMBER_ORPHAN },
      data: { organizationId: ORG },
    });

    await expect(
      assertNoOrphanTenantRows(appPrisma, "start under TENANCY_RLS=enforce"),
    ).resolves.toBeUndefined();
  });
});
