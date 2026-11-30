// Organization-scoped background sweeps against a real PostgreSQL database
// (PR 11 of the tenancy plan). Runs only when TEST_DATABASE_URL is set. It builds
// a scratch database (full schema), seeds two organizations × two programs, then
// installs the generated RLS policies and the SECURITY DEFINER org resolvers so
// the sweeps can enumerate orgs and drain legacy jobs through the least-privileged
// app role under `enforce`.
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createTenantPrismaClient } from "@loyaltyos/tenancy";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { installOrgResolvers } from "../lib/provision-db-roles.js";
import { enableRlsPolicies } from "../lib/provision-rls-policies.js";
import {
  forEachOrganization,
  listOrganizationIds,
  resolveNotificationOrganizationId,
  withOrganizationContext,
} from "../lib/tenancy-sweeps.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (process.env.CI === "true" && !databaseUrl) {
  throw new Error("TEST_DATABASE_URL is required in CI (tenancy sweep tests must not be skipped)");
}

const SCRATCH_DB = "loyaltyos_test_sweeps";
const APP_ROLE_NAME = "tenancy_sweeps_app";
const APP_ROLE_PASSWORD = "tenancy_sweeps_app_pw";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..", "..", "..");
const schemaPath = join(repoRoot, "apps", "api", "prisma", "schema.prisma");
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

describe.skipIf(!databaseUrl)("tenancy background sweeps (PostgreSQL)", () => {
  let adminPrisma: PrismaClient;
  let appPrisma: PrismaClient;
  let enforceApp: PrismaClient;

  const suffix = Date.now().toString();
  const ORG_A = `org_sweep_a_${suffix}`;
  const ORG_B = `org_sweep_b_${suffix}`;
  const PROG_A = `prog_sweep_a_${suffix}`;
  const PROG_B = `prog_sweep_b_${suffix}`;
  const MEMBER_A = `m_sweep_a_${suffix}`;
  const MEMBER_B = `m_sweep_b_${suffix}`;
  const NOTIF_A = `n_sweep_a_${suffix}`;
  const NOTIF_B = `n_sweep_b_${suffix}`;

  beforeAll(async () => {
    adminPrisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await adminPrisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
    // Roles are cluster-wide; drop any leftover from a prior (possibly failed) run.
    await adminPrisma
      .$executeRawUnsafe(`DROP ROLE IF EXISTS ${APP_ROLE_NAME}`)
      .catch(() => undefined);
    await adminPrisma.$executeRawUnsafe(`CREATE DATABASE "${SCRATCH_DB}"`);

    // Full schema into the scratch database.
    execSync(`"${prismaBin}" migrate deploy --schema "${schemaPath}"`, {
      env: { ...process.env, DATABASE_URL: scratchUrl() },
      stdio: "pipe",
    });

    const owner = new PrismaClient({ datasources: { db: { url: scratchUrl() } } });

    // Least-privileged app role (superusers bypass RLS, so isolation must be
    // proven through a NOBYPASSRLS role).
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

    // The schema migration seeds a default `org_default` organization; remove it
    // so the test controls the exact org set (listOrganizationIds must return
    // only the two seeded orgs).
    await owner.organization.deleteMany({ where: { id: "org_default" } });

    // Two organizations × two programs, one member + one notification each.
    await owner.organization.create({ data: { id: ORG_A, name: "Org A" } });
    await owner.organization.create({ data: { id: ORG_B, name: "Org B" } });
    await owner.program.create({ data: { id: PROG_A, name: "Prog A", organizationId: ORG_A } });
    await owner.program.create({ data: { id: PROG_B, name: "Prog B", organizationId: ORG_B } });
    await owner.member.create({
      data: { id: MEMBER_A, programId: PROG_A, organizationId: ORG_A },
    });
    await owner.member.create({
      data: { id: MEMBER_B, programId: PROG_B, organizationId: ORG_B },
    });
    await owner.notification.create({
      data: { id: NOTIF_A, memberId: MEMBER_A, organizationId: ORG_A, channel: "EMAIL" },
    });
    await owner.notification.create({
      data: { id: NOTIF_B, memberId: MEMBER_B, organizationId: ORG_B, channel: "EMAIL" },
    });

    // Install the generated RLS policies on every tenant table, plus the
    // SECURITY DEFINER org resolvers the sweeps rely on to enumerate orgs and
    // drain legacy jobs.
    await enableRlsPolicies(owner);
    await installOrgResolvers(owner, APP_ROLE_NAME);
    await owner.$disconnect();

    appPrisma = new PrismaClient({ datasources: { db: { url: appRoleUrl() } } });
    enforceApp = createTenantPrismaClient(appPrisma, { mode: "enforce" });
  }, 60_000);

  afterAll(async () => {
    await appPrisma?.$disconnect();
    await adminPrisma
      ?.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`)
      .catch(() => undefined);
    await adminPrisma
      ?.$executeRawUnsafe(`DROP ROLE IF EXISTS ${APP_ROLE_NAME}`)
      .catch(() => undefined);
    await adminPrisma?.$disconnect();
  }, 60_000);

  it("listOrganizationIds returns every organization via the SECURITY DEFINER function", async () => {
    const ids = await listOrganizationIds(appPrisma);
    expect(ids.sort()).toEqual([ORG_A, ORG_B].sort());
  });

  it("forEachOrganization processes each org in its own tenant context (isolation)", async () => {
    const seen: Record<string, string[]> = {};
    const summary = await forEachOrganization(async (organizationId) => {
      const members = await enforceApp.member.findMany({ select: { id: true } });
      seen[organizationId] = members.map((m) => m.id).sort();
    }, appPrisma);

    expect(summary).toEqual({ processed: 2, failed: [] });
    expect(seen[ORG_A]).toEqual([MEMBER_A]);
    expect(seen[ORG_B]).toEqual([MEMBER_B]);
  });

  it("isolates a failing org from the others and reports the failure", async () => {
    const summary = await forEachOrganization(async (organizationId) => {
      if (organizationId === ORG_A) {
        throw new Error("boom");
      }
      // Org B still processes its own rows.
      await enforceApp.member.count();
    }, appPrisma);

    expect(summary.processed).toBe(1);
    expect(summary.failed).toHaveLength(1);
    expect(summary.failed[0]?.organizationId).toBe(ORG_A);
  });

  it("delivers a legacy job (no organizationId) via the SECURITY DEFINER resolver", async () => {
    const prev = process.env.TENANCY_RLS;
    process.env.TENANCY_RLS = "enforce";
    try {
      const notification = await withOrganizationContext(
        undefined,
        () => resolveNotificationOrganizationId(NOTIF_A, appPrisma),
        () => enforceApp.notification.findUniqueOrThrow({ where: { id: NOTIF_A } }),
      );
      expect(notification.id).toBe(NOTIF_A);
      expect(notification.organizationId).toBe(ORG_A);
    } finally {
      if (prev === undefined) {
        delete process.env.TENANCY_RLS;
      } else {
        process.env.TENANCY_RLS = prev;
      }
    }
  });

  it("uses the payload organizationId when present (never hits the resolver)", async () => {
    const notification = await withOrganizationContext(
      ORG_B,
      () => {
        throw new Error("resolver must not run");
      },
      () => enforceApp.notification.findUniqueOrThrow({ where: { id: NOTIF_B } }),
    );
    expect(notification.id).toBe(NOTIF_B);
  });

  it("org resolvers are callable by the app role (SECURITY DEFINER, EXECUTE granted)", async () => {
    const notifOrg = await appPrisma.$queryRawUnsafe<{ org: string | null }[]>(
      `SELECT public.app_org_for_notification($1) AS org`,
      NOTIF_A,
    );
    expect(notifOrg[0]?.org).toBe(ORG_A);

    const missingBatch = await appPrisma.$queryRawUnsafe<{ org: string | null }[]>(
      `SELECT public.app_org_for_giftcard_batch($1) AS org`,
      "nonexistent",
    );
    expect(missingBatch[0]?.org ?? null).toBeNull();
  });
});
