// Real upgrade test (PR 7, review point 4). It proves a v1.9.3 install that
// upgrades to this PR — running only `prisma migrate deploy`, with NO manual
// `tenancy:backfill-users` script — does not lock its admins out. Runs only when
// TEST_DATABASE_URL is set.
//
// The test builds a scratch database at the v1.9.3 schema (every migration
// before `add_tenancy_identity_models`), seeds two programs, three admins
// (SUPER_ADMIN / OPERATOR / ANALYST, the ANALYST inactive), one active session
// per admin and two personal access tokens (one owned by the inactive ANALYST),
// then applies the remaining migrations and boots the real API in-process
// against the scratch database. It verifies:
//   (a) each pre-migration session cookie still works on /admin/me with the same
//       role/program (the inactive admin's session is rejected);
//   (b) active admins log in with their usual password, the inactive one cannot;
//   (c) the pre-migration PAT still works;
//   (d) an OPERATOR scoped to program A cannot touch program B (403);
//   (e) the same holds under TENANCY_ADMIN_AUTH=legacy, and org endpoints 404;
//   (f) both pre-migration PATs are rebound to their owner's membership, and the
//       inactive admin's PAT is rejected with 401.
import { execSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { hashPassword } from "@loyaltyos/core";
import { createPrismaClient } from "@loyaltyos/db";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { apiKeyPrefix, generateToken, hashToken } from "../lib/personal-access-token.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (process.env.CI === "true" && !databaseUrl) {
  throw new Error("TEST_DATABASE_URL is required in CI (upgrade test must not be skipped)");
}

// The first tenancy migration. Everything that sorts before it is the v1.9.3
// (pre-tenancy) schema; everything after it is applied by the upgrade.
const TENANCY_MIGRATION = "20261120000000_add_tenancy_identity_models";
const SCRATCH_DB = "loyaltyos_test_upgrade";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..", "..", "..");
const schemaPath = join(repoRoot, "apps", "api", "prisma", "schema.prisma");
const migrationsDir = join(repoRoot, "apps", "api", "prisma", "migrations");
const prismaBin = join(repoRoot, "apps", "api", "node_modules", ".bin", "prisma");

// Prisma 7 resolves the datasource URL and the migrations directory from
// `prisma.config.ts`, not from `--schema`. The upgrade rewrites migrations in two
// stages (the v1.9.3 subset, then the full set), each with a different migrations
// directory, so a single temp config reads the schema/migrations paths from env
// and both stages reuse it.
const prismaConfig = [
  'import { defineConfig } from "prisma/config";',
  "export default defineConfig({",
  "  schema: process.env.UPGRADE_SCHEMA_PATH,",
  "  migrations: { path: process.env.UPGRADE_MIGRATIONS_PATH },",
  "  datasource: { url: process.env.DATABASE_URL },",
  "});",
].join("\n");

function scratchUrl(): string {
  const url = new URL(databaseUrl!);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
}

const PASSWORD = "upgrade-test-pw";
const PROGRAM_A = "prog_upg_a";
const PROGRAM_B = "prog_upg_b";
const ADMIN_SUPER = "adm_upg_super";
const ADMIN_OPERATOR = "adm_upg_operator";
const ADMIN_ANALYST = "adm_upg_analyst";
const SESSION_SUPER = "upg_session_super";
const SESSION_OPERATOR = "upg_session_operator";
const SESSION_ANALYST = "upg_session_analyst";
const EMAIL_SUPER = "super@upgrade.loyaltyos.dev";
const EMAIL_OPERATOR = "operator@upgrade.loyaltyos.dev";
const EMAIL_ANALYST = "analyst@upgrade.loyaltyos.dev";

// Each login consumes a slot in the `/admin/login` rate limit (max 5/min, keyed
// by IP). Assign a unique remoteAddress per login so the test never trips it.
let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `10.30.${ipCounter}.1`;
}

function cookieFor(sessionId: string): string {
  return `loyaltyos_admin_session=${sessionId}`;
}

describe.skipIf(!databaseUrl)("v1.9.3 → current admin-auth upgrade", () => {
  let app: FastifyInstance;
  let patToken: string;
  let inactivePatToken: string;
  let tmp: string;

  beforeAll(async () => {
    const adminPrisma = createPrismaClient({ connectionString: databaseUrl });
    await adminPrisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
    await adminPrisma.$executeRawUnsafe(`CREATE DATABASE "${SCRATCH_DB}"`);
    await adminPrisma.$disconnect();

    // 1. Apply the v1.9.3 migrations (everything before the tenancy migration).
    tmp = mkdtempSync(join(tmpdir(), "loyaltyos-upg-"));
    cpSync(schemaPath, join(tmp, "schema.prisma"));
    const tmpMigrations = join(tmp, "migrations");
    mkdirSync(tmpMigrations, { recursive: true });
    cpSync(join(migrationsDir, "migration_lock.toml"), join(tmpMigrations, "migration_lock.toml"));
    const isMigrationDir = (entry: string): boolean => /^\d{14}_/.test(entry);
    for (const entry of readdirSync(migrationsDir)) {
      if (isMigrationDir(entry) && entry < TENANCY_MIGRATION) {
        cpSync(join(migrationsDir, entry), join(tmpMigrations, entry), { recursive: true });
      }
    }
    writeFileSync(join(tmp, "prisma.config.ts"), prismaConfig);
    const env = {
      ...process.env,
      DATABASE_URL: scratchUrl(),
      UPGRADE_SCHEMA_PATH: join(tmp, "schema.prisma"),
      UPGRADE_MIGRATIONS_PATH: tmpMigrations,
    };
    execSync(`"${prismaBin}" migrate deploy --config "${join(tmp, "prisma.config.ts")}"`, {
      env,
      stdio: "pipe",
    });

    // 2. Seed v1.9.3-style data: two programs, three admins (one inactive), one
    // active session per admin, and two PATs (one owned by the SUPER_ADMIN, one
    // by the inactive ANALYST).
    const passwordHash = await hashPassword(PASSWORD);
    const pat = generateToken();
    patToken = pat.token;
    const inactivePat = generateToken();
    inactivePatToken = inactivePat.token;

    const seed = createPrismaClient({ connectionString: scratchUrl() });
    const statements = [
      `INSERT INTO "Program" ("id", "name", "updatedAt") VALUES ('${PROGRAM_A}', 'Upgrade Program A', NOW())`,
      `INSERT INTO "Program" ("id", "name", "updatedAt") VALUES ('${PROGRAM_B}', 'Upgrade Program B', NOW())`,
      `INSERT INTO "AdminUser" ("id", "programId", "email", "passwordHash", "name", "role", "isActive", "updatedAt") VALUES ('${ADMIN_SUPER}', '${PROGRAM_A}', '${EMAIL_SUPER}', '${passwordHash}', 'Upgrade Super', 'SUPER_ADMIN', true, NOW())`,
      `INSERT INTO "AdminUser" ("id", "programId", "email", "passwordHash", "name", "role", "isActive", "updatedAt") VALUES ('${ADMIN_OPERATOR}', '${PROGRAM_A}', '${EMAIL_OPERATOR}', '${passwordHash}', 'Upgrade Operator', 'OPERATOR', true, NOW())`,
      `INSERT INTO "AdminUser" ("id", "programId", "email", "passwordHash", "name", "role", "isActive", "updatedAt") VALUES ('${ADMIN_ANALYST}', '${PROGRAM_A}', '${EMAIL_ANALYST}', '${passwordHash}', 'Upgrade Analyst', 'ANALYST', false, NOW())`,
      `INSERT INTO "AdminSession" ("id", "userId", "expiresAt") VALUES ('${SESSION_SUPER}', '${ADMIN_SUPER}', NOW() + INTERVAL '8 hours')`,
      `INSERT INTO "AdminSession" ("id", "userId", "expiresAt") VALUES ('${SESSION_OPERATOR}', '${ADMIN_OPERATOR}', NOW() + INTERVAL '8 hours')`,
      `INSERT INTO "AdminSession" ("id", "userId", "expiresAt") VALUES ('${SESSION_ANALYST}', '${ADMIN_ANALYST}', NOW() + INTERVAL '8 hours')`,
      `INSERT INTO "PersonalAccessToken" ("id", "adminUserId", "name", "tokenHash", "prefix", "role", "expiresAt") VALUES ('pat_upg', '${ADMIN_SUPER}', 'upgrade-pat', '${pat.tokenHash}', '${pat.prefix}', 'SUPER_ADMIN', NOW() + INTERVAL '30 days')`,
      `INSERT INTO "PersonalAccessToken" ("id", "adminUserId", "name", "tokenHash", "prefix", "role", "expiresAt") VALUES ('pat_upg_inactive', '${ADMIN_ANALYST}', 'upgrade-pat-inactive', '${inactivePat.tokenHash}', '${inactivePat.prefix}', 'ANALYST', NOW() + INTERVAL '30 days')`,
      // Pre-migration ApiKey rows (plaintext `key` column at v1.9.3): one SERVER and
      // one CLIENT, both bound to PROGRAM_A. The hash migration re-hashes them in
      // place without invalidating either.
      `INSERT INTO "ApiKey" ("id", "programId", "key", "scope", "name", "isActive") VALUES ('api_upg_server', '${PROGRAM_A}', 'upg-server-key', 'SERVER', 'upgrade-server', true)`,
      `INSERT INTO "ApiKey" ("id", "programId", "key", "scope", "name", "isActive") VALUES ('api_upg_client', '${PROGRAM_A}', 'upg-client-key', 'CLIENT', 'upgrade-client', true)`,
    ];
    for (const sql of statements) {
      await seed.$executeRawUnsafe(sql);
    }
    await seed.$disconnect();

    // 3. Apply this PR's migrations on top of the v1.9.3 data — no manual
    // backfill script. The migration's own idempotent backfill mirrors every
    // AdminUser into User + OrganizationMembership and remaps the sessions.
    execSync(`"${prismaBin}" migrate deploy --config "${join(tmp, "prisma.config.ts")}"`, {
      env: {
        ...env,
        UPGRADE_SCHEMA_PATH: schemaPath,
        UPGRADE_MIGRATIONS_PATH: migrationsDir,
      },
      stdio: "pipe",
    });

    // 4. Boot the real API against the scratch DB. DATABASE_URL must be set
    // before db.ts is imported (it constructs the Prisma client eagerly).
    process.env.DATABASE_URL = scratchUrl();
    process.env.TENANCY_ADMIN_AUTH = "user";
    const { buildApp } = await import("../app.js");
    app = await buildApp({ logger: false });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    // db.ts's Prisma client keeps a connection to the scratch DB; disconnect it
    // before the DROP DATABASE below.
    const { prisma } = await import("../db.js");
    await prisma.$disconnect();
    const cleanup = createPrismaClient({ connectionString: databaseUrl });
    await cleanup.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
    await cleanup.$disconnect();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }, 30_000);

  it("(a) remaps pre-migration sessions to the identity User with the same role/program", async () => {
    const superRes = await app.inject({
      method: "GET",
      url: "/api/v1/admin/me",
      headers: { cookie: cookieFor(SESSION_SUPER) },
    });
    expect(superRes.statusCode).toBe(200);
    expect(superRes.json().data.role).toBe("SUPER_ADMIN");
    expect(superRes.json().data.programId).toBe(PROGRAM_A);

    const operatorRes = await app.inject({
      method: "GET",
      url: "/api/v1/admin/me",
      headers: { cookie: cookieFor(SESSION_OPERATOR) },
    });
    expect(operatorRes.statusCode).toBe(200);
    expect(operatorRes.json().data.role).toBe("OPERATOR");
    expect(operatorRes.json().data.programId).toBe(PROGRAM_A);

    // The inactive admin's session is remapped but its User/membership are
    // DISABLED, so the next request is rejected.
    const analystRes = await app.inject({
      method: "GET",
      url: "/api/v1/admin/me",
      headers: { cookie: cookieFor(SESSION_ANALYST) },
    });
    expect(analystRes.statusCode).toBe(401);
  });

  it("(b) active admins log in with their usual password; the inactive one cannot", async () => {
    const superLogin = await app.inject({
      method: "POST",
      url: "/api/v1/admin/login",
      remoteAddress: nextIp(),
      payload: { email: EMAIL_SUPER, password: PASSWORD },
    });
    expect(superLogin.statusCode).toBe(200);
    expect(superLogin.json().data.admin.role).toBe("SUPER_ADMIN");

    const operatorLogin = await app.inject({
      method: "POST",
      url: "/api/v1/admin/login",
      remoteAddress: nextIp(),
      payload: { email: EMAIL_OPERATOR, password: PASSWORD },
    });
    expect(operatorLogin.statusCode).toBe(200);
    expect(operatorLogin.json().data.admin.role).toBe("OPERATOR");

    const analystLogin = await app.inject({
      method: "POST",
      url: "/api/v1/admin/login",
      remoteAddress: nextIp(),
      payload: { email: EMAIL_ANALYST, password: PASSWORD },
    });
    expect(analystLogin.statusCode).toBe(401);
  });

  it("(c) the pre-migration PAT still works", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/me",
      headers: { authorization: `Bearer ${patToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.role).toBe("SUPER_ADMIN");
    expect(res.json().data.programId).toBe(PROGRAM_A);
  });

  it("(d) an OPERATOR scoped to program A cannot touch program B", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: { cookie: cookieFor(SESSION_OPERATOR), "x-program-id": PROGRAM_B },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("FORBIDDEN");
  });

  it("(e) legacy mode logs in against AdminUser and hides org endpoints", async () => {
    process.env.TENANCY_ADMIN_AUTH = "legacy";
    try {
      const superLogin = await app.inject({
        method: "POST",
        url: "/api/v1/admin/login",
        remoteAddress: nextIp(),
        payload: { email: EMAIL_SUPER, password: PASSWORD },
      });
      expect(superLogin.statusCode).toBe(200);
      expect(superLogin.json().data.admin.role).toBe("SUPER_ADMIN");

      const analystLogin = await app.inject({
        method: "POST",
        url: "/api/v1/admin/login",
        remoteAddress: nextIp(),
        payload: { email: EMAIL_ANALYST, password: PASSWORD },
      });
      expect(analystLogin.statusCode).toBe(401);

      const patRes = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { authorization: `Bearer ${patToken}` },
      });
      expect(patRes.statusCode).toBe(200);

      const orgRes = await app.inject({
        method: "GET",
        url: "/api/v1/admin/organizations",
        headers: { cookie: cookieFor(SESSION_SUPER) },
      });
      expect(orgRes.statusCode).toBe(404);
    } finally {
      process.env.TENANCY_ADMIN_AUTH = "user";
    }
  });

  it("(f) both PATs rebound to their owner's membership; the inactive admin's is 401", async () => {
    const check = createPrismaClient({ connectionString: scratchUrl() });
    try {
      const pat = await check.personalAccessToken.findUnique({
        where: { id: "pat_upg" },
        include: { membership: { include: { user: true } } },
      });
      expect(pat?.membership).not.toBeNull();
      expect(pat?.membership?.user?.email).toBe(EMAIL_SUPER);
      expect(pat?.membership?.organizationId).toBe("org_default");

      const inactivePat = await check.personalAccessToken.findUnique({
        where: { id: "pat_upg_inactive" },
        include: { membership: { include: { user: true } } },
      });
      // The inactive admin's PAT is still rebound to its membership (not orphaned
      // and dropped) — but its User/membership are DISABLED, so it cannot
      // authenticate.
      expect(inactivePat?.membership).not.toBeNull();

      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { authorization: `Bearer ${inactivePatToken}` },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await check.$disconnect();
    }
  });

  it("(g) pre-migration SERVER and CLIENT API keys are hashed and still authenticate", async () => {
    const check = createPrismaClient({ connectionString: scratchUrl() });
    try {
      const server = await check.apiKey.findUnique({ where: { id: "api_upg_server" } });
      expect(server?.keyHash).toBe(hashToken("upg-server-key"));
      expect(server?.prefix).toBe(apiKeyPrefix("upg-server-key"));

      const client = await check.apiKey.findUnique({ where: { id: "api_upg_client" } });
      expect(client?.keyHash).toBe(hashToken("upg-client-key"));
      expect(client?.prefix).toBe(apiKeyPrefix("upg-client-key"));
    } finally {
      await check.$disconnect();
    }

    // The SERVER key still reaches a SERVER-scoped route (programId from the key).
    const serverRes = await app.inject({
      method: "GET",
      url: "/api/v1/members",
      headers: { "x-api-key": "upg-server-key" },
    });
    expect(serverRes.statusCode).toBe(200);

    // The CLIENT key still reaches the public rewards catalog.
    const clientRes = await app.inject({
      method: "GET",
      url: "/api/v1/rewards",
      headers: { "x-api-key": "upg-client-key" },
    });
    expect(clientRes.statusCode).toBe(200);
  });
});
