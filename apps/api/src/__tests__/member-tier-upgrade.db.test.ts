// Real upgrade test for the `member_tier_single_active` migration. It proves a
// v1.10.0 install (which ran tier evaluation fire-and-forget and in parallel,
// with no uniqueness guard) that upgrades to this release — running only
// `prisma migrate deploy` — does not abort on a pre-existing duplicate active
// MemberTier: the migration resolves the duplicates deterministically before
// CREATE UNIQUE INDEX, and the API still boots. Runs only when TEST_DATABASE_URL
// is set.
//
// The test builds a scratch database at the v1.10.0 schema (every migration
// before `add_event_fanout_completed_at`), seeds an organization/program with
// members holding duplicate active MemberTier rows (the parallel-eval race), then
// applies the remaining migrations and boots the real API in-process. It verifies:
//   (a) a member with two active tiers of different rank keeps the highest rank;
//   (b) a member with two active rows of the same tier keeps the most recent
//       upgradedAt;
//   (c) a member without duplicates is left untouched;
//   (d) the API boots against the migrated database.
import { execSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createPrismaClient } from "@loyaltyos/db";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (process.env.CI === "true" && !databaseUrl) {
  throw new Error(
    "TEST_DATABASE_URL is required in CI (member-tier dedup upgrade test must not be skipped)",
  );
}

// The first v1.11.0 migration. Everything that sorts before it is the v1.10.0
// (last release) schema; everything after it is applied by the upgrade.
const V110_MIGRATION = "20261210000000_add_event_fanout_completed_at";
const SCRATCH_DB = "loyaltyos_test_tier_upgrade";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..", "..", "..");
const schemaPath = join(repoRoot, "apps", "api", "prisma", "schema.prisma");
const migrationsDir = join(repoRoot, "apps", "api", "prisma", "migrations");
const prismaBin = join(repoRoot, "apps", "api", "node_modules", ".bin", "prisma");

// Same temp-config approach as upgrade.db.test.ts: Prisma 7 resolves the schema
// and migrations directory from `prisma.config.ts`, not `--schema`, so a single
// temp config reads both paths from env and the two-stage rewrite (the v1.10.0
// subset, then the full set) reuses it.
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

const ORG = "org_upg_tier";
const PROGRAM = "prog_upg_tier";
const TIER_BRONZE = "tier_upg_bronze";
const TIER_SILVER = "tier_upg_silver";
const TIER_GOLD = "tier_upg_gold";
const MEMBER_RANK = "mem_upg_rank";
const MEMBER_TIE = "mem_upg_tie";
const MEMBER_CLEAN = "mem_upg_clean";
const PROGRAM_MM = "prog_upg_mm";
const TIER_MM_LOW = "tier_upg_mm_low";
const TIER_MM_HIGH = "tier_upg_mm_high";
const MEMBER_MM = "mem_upg_mm";

describe.skipIf(!databaseUrl)("v1.10.0 → current member-tier dedup upgrade", () => {
  let app: FastifyInstance;
  let tmp: string;

  beforeAll(async () => {
    const adminPrisma = createPrismaClient({ connectionString: databaseUrl });
    await adminPrisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
    await adminPrisma.$executeRawUnsafe(`CREATE DATABASE "${SCRATCH_DB}"`);
    await adminPrisma.$disconnect();

    // 1. Apply the v1.10.0 migrations (everything before the first v1.11.0 one).
    tmp = mkdtempSync(join(tmpdir(), "loyaltyos-tier-upg-"));
    cpSync(schemaPath, join(tmp, "schema.prisma"));
    const tmpMigrations = join(tmp, "migrations");
    mkdirSync(tmpMigrations, { recursive: true });
    cpSync(join(migrationsDir, "migration_lock.toml"), join(tmpMigrations, "migration_lock.toml"));
    const isMigrationDir = (entry: string): boolean => /^\d{14}_/.test(entry);
    for (const entry of readdirSync(migrationsDir)) {
      if (isMigrationDir(entry) && entry < V110_MIGRATION) {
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

    // 2. Seed v1.10.0-style data, including the duplicate active tiers the
    // migration must resolve.
    const seed = createPrismaClient({ connectionString: scratchUrl() });
    const statements = [
      `INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES ('${ORG}', 'Tier Upgrade Org', NOW())`,
      `INSERT INTO "Program" ("id", "organizationId", "name", "updatedAt") VALUES ('${PROGRAM}', '${ORG}', 'Tier Upgrade Program', NOW())`,
      `INSERT INTO "Tier" ("id", "programId", "organizationId", "name", "rank", "updatedAt") VALUES ('${TIER_BRONZE}', '${PROGRAM}', '${ORG}', 'Bronze', 1, NOW())`,
      `INSERT INTO "Tier" ("id", "programId", "organizationId", "name", "rank", "updatedAt") VALUES ('${TIER_SILVER}', '${PROGRAM}', '${ORG}', 'Silver', 2, NOW())`,
      `INSERT INTO "Tier" ("id", "programId", "organizationId", "name", "rank", "updatedAt") VALUES ('${TIER_GOLD}', '${PROGRAM}', '${ORG}', 'Gold', 3, NOW())`,
      `INSERT INTO "Member" ("id", "programId", "organizationId", "updatedAt") VALUES ('${MEMBER_RANK}', '${PROGRAM}', '${ORG}', NOW())`,
      `INSERT INTO "Member" ("id", "programId", "organizationId", "updatedAt") VALUES ('${MEMBER_TIE}', '${PROGRAM}', '${ORG}', NOW())`,
      `INSERT INTO "Member" ("id", "programId", "organizationId", "updatedAt") VALUES ('${MEMBER_CLEAN}', '${PROGRAM}', '${ORG}', NOW())`,
      // MEMBER_RANK: two active tiers of DIFFERENT rank — a stale rank-1 tier left
      // active by a concurrent fan-out plus the correct rank-3 tier. Highest rank
      // must win.
      `INSERT INTO "MemberTier" ("id", "memberId", "organizationId", "tierId", "upgradedAt") VALUES ('mt_upg_rank_bronze', '${MEMBER_RANK}', '${ORG}', '${TIER_BRONZE}', NOW() - INTERVAL '2 hours')`,
      `INSERT INTO "MemberTier" ("id", "memberId", "organizationId", "tierId", "upgradedAt") VALUES ('mt_upg_rank_gold', '${MEMBER_RANK}', '${ORG}', '${TIER_GOLD}', NOW() - INTERVAL '1 hour')`,
      // MEMBER_TIE: two active rows of the SAME tier (identical rank) — the more
      // realistic race where two concurrent jobs insert the same tier. The most
      // recent upgradedAt must win.
      `INSERT INTO "MemberTier" ("id", "memberId", "organizationId", "tierId", "upgradedAt") VALUES ('mt_upg_tie_old', '${MEMBER_TIE}', '${ORG}', '${TIER_SILVER}', NOW() - INTERVAL '3 hours')`,
      `INSERT INTO "MemberTier" ("id", "memberId", "organizationId", "tierId", "upgradedAt") VALUES ('mt_upg_tie_new', '${MEMBER_TIE}', '${ORG}', '${TIER_SILVER}', NOW() - INTERVAL '30 minutes')`,
      // MEMBER_CLEAN: a single active tier — must be left untouched.
      `INSERT INTO "MemberTier" ("id", "memberId", "organizationId", "tierId", "upgradedAt") VALUES ('mt_upg_clean', '${MEMBER_CLEAN}', '${ORG}', '${TIER_GOLD}', NOW() - INTERVAL '1 hour')`,
      // MEMBER_MM: two active tiers whose MemberTier rows carry NULL organizationId
      // while the high tier's Tier row has a non-NULL organizationId (a v1.10.0
      // backfill mismatch). The dedup must resolve by rank crossing on t."id"
      // alone — an organizationId join would fail on the high tier and wrongly
      // keep the low one.
      `INSERT INTO "Program" ("id", "organizationId", "name", "updatedAt") VALUES ('${PROGRAM_MM}', '${ORG}', 'Mismatch Program', NOW())`,
      `INSERT INTO "Tier" ("id", "programId", "organizationId", "name", "rank", "updatedAt") VALUES ('${TIER_MM_LOW}', '${PROGRAM_MM}', NULL, 'MM Low', 1, NOW())`,
      `INSERT INTO "Tier" ("id", "programId", "organizationId", "name", "rank", "updatedAt") VALUES ('${TIER_MM_HIGH}', '${PROGRAM_MM}', '${ORG}', 'MM High', 3, NOW())`,
      `INSERT INTO "Member" ("id", "programId", "organizationId", "updatedAt") VALUES ('${MEMBER_MM}', '${PROGRAM_MM}', NULL, NOW())`,
      `INSERT INTO "MemberTier" ("id", "memberId", "organizationId", "tierId", "upgradedAt") VALUES ('mt_upg_mm_low', '${MEMBER_MM}', NULL, '${TIER_MM_LOW}', NOW() - INTERVAL '2 hours')`,
      `INSERT INTO "MemberTier" ("id", "memberId", "organizationId", "tierId", "upgradedAt") VALUES ('mt_upg_mm_high', '${MEMBER_MM}', NULL, '${TIER_MM_HIGH}', NOW() - INTERVAL '1 hour')`,
    ];
    for (const sql of statements) {
      await seed.$executeRawUnsafe(sql);
    }
    await seed.$disconnect();

    // 3. Apply this release's migrations on top of the v1.10.0 data — no manual
    // backfill. The member_tier_single_active migration resolves the duplicates
    // before creating the partial unique index.
    execSync(`"${prismaBin}" migrate deploy --config "${join(tmp, "prisma.config.ts")}"`, {
      env: {
        ...env,
        UPGRADE_SCHEMA_PATH: schemaPath,
        UPGRADE_MIGRATIONS_PATH: migrationsDir,
      },
      stdio: "pipe",
    });

    // 4. Boot the real API against the scratch DB. DATABASE_URL must be set before
    // db.ts is imported (it constructs the Prisma client eagerly).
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

  it("(a) keeps the highest-rank active tier and downgrades the lower-rank one", async () => {
    const check = createPrismaClient({ connectionString: scratchUrl() });
    try {
      const active = await check.memberTier.findMany({
        where: { memberId: MEMBER_RANK, downgradedAt: null },
      });
      expect(active).toHaveLength(1);
      expect(active[0]?.tierId).toBe(TIER_GOLD);

      const bronze = await check.memberTier.findUnique({ where: { id: "mt_upg_rank_bronze" } });
      expect(bronze?.downgradedAt).not.toBeNull();
    } finally {
      await check.$disconnect();
    }
  });

  it("(b) keeps the most recent upgradedAt for a same-tier duplicate", async () => {
    const check = createPrismaClient({ connectionString: scratchUrl() });
    try {
      const active = await check.memberTier.findMany({
        where: { memberId: MEMBER_TIE, downgradedAt: null },
      });
      expect(active).toHaveLength(1);
      expect(active[0]?.id).toBe("mt_upg_tie_new");

      const old = await check.memberTier.findUnique({ where: { id: "mt_upg_tie_old" } });
      expect(old?.downgradedAt).not.toBeNull();
    } finally {
      await check.$disconnect();
    }
  });

  it("(c) leaves a member without duplicates untouched", async () => {
    const check = createPrismaClient({ connectionString: scratchUrl() });
    try {
      const active = await check.memberTier.findMany({
        where: { memberId: MEMBER_CLEAN, downgradedAt: null },
      });
      expect(active).toHaveLength(1);
      expect(active[0]?.id).toBe("mt_upg_clean");
      expect(active[0]?.downgradedAt).toBeNull();
    } finally {
      await check.$disconnect();
    }
  });

  it("(d) the API boots against the migrated database", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
  });

  it("(e) keeps the highest-rank tier when MemberTier and Tier organizationId differ", async () => {
    const check = createPrismaClient({ connectionString: scratchUrl() });
    try {
      const active = await check.memberTier.findMany({
        where: { memberId: MEMBER_MM, downgradedAt: null },
      });
      expect(active).toHaveLength(1);
      expect(active[0]?.id).toBe("mt_upg_mm_high");

      const low = await check.memberTier.findUnique({ where: { id: "mt_upg_mm_low" } });
      expect(low?.downgradedAt).not.toBeNull();
    } finally {
      await check.$disconnect();
    }
  });
});
