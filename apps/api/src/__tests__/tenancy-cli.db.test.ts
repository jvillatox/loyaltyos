// Production CLI scripts under real RLS (PR 11 of the tenancy plan). Runs only
// when TEST_DATABASE_URL is set; builds a scratch database (full schema) and
// installs the generated RLS policies.
//
// The audited CLIs (`admin:create`, `admin:token:*`, `admin:apikey:*`) touch only
// GLOBAL models (Organization, User, OrganizationMembership, AdminUser,
// PersonalAccessToken, ApiKey) — none of which are RLS-locked — so they run under
// `TENANCY_RLS=enforce` without a tenant context. Their `Program`/`AdminUser`
// foreign keys are checked by the DB's referential-integrity machinery, which
// PostgreSQL exempts from RLS. These tests prove that invariant: the core
// operations each CLI performs succeed through the least-privileged app role.
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createTenantPrismaClient } from "@loyaltyos/tenancy";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAdminUser } from "../admin-create.js";
import { enableRlsPolicies } from "../lib/provision-rls-policies.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (process.env.CI === "true" && !databaseUrl) {
  throw new Error("TEST_DATABASE_URL is required in CI (tenancy CLI tests must not be skipped)");
}

const SCRATCH_DB = "loyaltyos_test_cli";
const APP_ROLE_NAME = "tenancy_cli_app";
const APP_ROLE_PASSWORD = "tenancy_cli_app_pw";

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

describe.skipIf(!databaseUrl)("production CLI scripts under RLS (PostgreSQL)", () => {
  let adminPrisma: PrismaClient;
  let enforceApp: PrismaClient;

  const suffix = Date.now().toString();
  const ORG = "org_default";
  const PROG = `prog_cli_${suffix}`;

  beforeAll(async () => {
    adminPrisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await adminPrisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
    await adminPrisma
      .$executeRawUnsafe(`DROP ROLE IF EXISTS ${APP_ROLE_NAME}`)
      .catch(() => undefined);
    await adminPrisma.$executeRawUnsafe(`CREATE DATABASE "${SCRATCH_DB}"`);

    execSync(`"${prismaBin}" migrate deploy --schema "${schemaPath}"`, {
      env: { ...process.env, DATABASE_URL: scratchUrl() },
      stdio: "pipe",
    });

    const owner = new PrismaClient({ datasources: { db: { url: scratchUrl() } } });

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

    // The default org the CLIs upsert into, plus a program for the AdminUser/ApiKey
    // foreign keys (referential-integrity checks bypass RLS). The schema migration
    // already seeds `org_default`, so upsert rather than create.
    await owner.organization.upsert({
      where: { id: ORG },
      create: { id: ORG, name: "Default" },
      update: { name: "Default" },
    });
    await owner.program.create({ data: { id: PROG, name: "Prog", organizationId: ORG } });

    await enableRlsPolicies(owner);
    await owner.$disconnect();

    const appPrisma = new PrismaClient({ datasources: { db: { url: appRoleUrl() } } });
    enforceApp = createTenantPrismaClient(appPrisma, { mode: "enforce" });
  }, 60_000);

  afterAll(async () => {
    await enforceApp?.$disconnect();
    await adminPrisma
      ?.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`)
      .catch(() => undefined);
    await adminPrisma
      ?.$executeRawUnsafe(`DROP ROLE IF EXISTS ${APP_ROLE_NAME}`)
      .catch(() => undefined);
    await adminPrisma?.$disconnect();
  }, 60_000);

  it("admin:create creates the identity + membership + AdminUser mirror under enforce", async () => {
    const email = `admin_cli_${suffix}@example.com`;
    const admin = await createAdminUser(enforceApp, {
      email,
      name: "CLI Admin",
      role: "OPERATOR",
      programId: PROG,
      passwordHash: "hashed",
    });

    expect(admin.email).toBe(email);
    expect(admin.programId).toBe(PROG);

    const user = await enforceApp.user.findUnique({ where: { email } });
    expect(user).not.toBeNull();
    const membership = await enforceApp.organizationMembership.findFirst({
      where: { userId: user!.id },
    });
    expect(membership?.role).toBe("OPERATOR");
    expect(membership?.programIds).toEqual([PROG]);
  });

  it("admin:token:create writes a PersonalAccessToken under enforce", async () => {
    const email = `token_cli_${suffix}@example.com`;
    const admin = await createAdminUser(enforceApp, {
      email,
      name: "Token Admin",
      role: "ANALYST",
      programId: PROG,
      passwordHash: "hashed",
    });
    const user = await enforceApp.user.findUnique({ where: { email } });
    const membership = await enforceApp.organizationMembership.findFirst({
      where: { userId: user!.id },
    });

    const token = await enforceApp.personalAccessToken.create({
      data: {
        membershipId: membership!.id,
        adminUserId: admin.id,
        name: "CI bot",
        tokenHash: `tokenhash_${suffix}`,
        prefix: "tok",
        role: "ANALYST",
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });

    expect(token.name).toBe("CI bot");
    expect(token.membershipId).toBe(membership!.id);
  });

  it("admin:apikey:create writes an ApiKey under enforce", async () => {
    const key = await enforceApp.apiKey.create({
      data: {
        programId: PROG,
        keyHash: `apikeyhash_${suffix}`,
        prefix: "loy",
        name: "Widget",
        scope: "CLIENT",
      },
    });

    expect(key.programId).toBe(PROG);
    expect(key.scope).toBe("CLIENT");
  });
});
