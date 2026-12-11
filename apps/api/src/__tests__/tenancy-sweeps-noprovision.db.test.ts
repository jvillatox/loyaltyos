// Regression test for the `isUndefinedFunction` driver-adapter fix. On a
// single-URL install without the SECURITY DEFINER org resolver provisioned (no
// LOYALTYOS_APP_DB_PASSWORD → no tenancy:provision), every per-org sweep (points
// expiry, reminders, settlement, gift cards) must still run under
// TENANCY_RLS=off: `listOrganizationIds` must fall back to the distinct
// Program.organizationId values when the resolver function does not exist
// (SQLSTATE 42883). Before the fix, the SQLSTATE was read from the Prisma 5
// `meta.code` shape and the fallback never activated, so every sweep threw 42883.
// Runs only when TEST_DATABASE_URL is set.
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PointsService } from "@loyaltyos/core";
import { createPrismaClient, type PrismaClient } from "@loyaltyos/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { forEachOrganization, listOrganizationIds } from "../lib/tenancy-sweeps.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (process.env.CI === "true" && !databaseUrl) {
  throw new Error("TEST_DATABASE_URL is required in CI (tenancy sweep tests must not be skipped)");
}

const SCRATCH_DB = "loyaltyos_test_sweeps_noprovision";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..", "..", "..");
const configPath = join(repoRoot, "apps", "api", "prisma.config.ts");
const prismaBin = join(repoRoot, "apps", "api", "node_modules", ".bin", "prisma");

function scratchUrl(): string {
  const url = new URL(databaseUrl!);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
}

describe.skipIf(!databaseUrl)(
  "tenancy background sweeps — off without provision (PostgreSQL)",
  () => {
    let adminPrisma: PrismaClient;
    let owner: PrismaClient;

    const suffix = Date.now().toString();
    const ORG_A = `org_noprov_a_${suffix}`;
    const ORG_B = `org_noprov_b_${suffix}`;
    const PROG_SETTLE = `prog_noprov_settle_${suffix}`;
    const PROG_EXPIRE = `prog_noprov_expire_${suffix}`;
    const MEMBER_SETTLE = `m_noprov_settle_${suffix}`;
    const MEMBER_EXPIRE = `m_noprov_expire_${suffix}`;
    const ACCT_SETTLE = `a_noprov_settle_${suffix}`;
    const ACCT_EXPIRE = `a_noprov_expire_${suffix}`;

    beforeAll(async () => {
      adminPrisma = createPrismaClient({ connectionString: databaseUrl });
      await adminPrisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
      await adminPrisma.$executeRawUnsafe(`CREATE DATABASE "${SCRATCH_DB}"`);

      execSync(`"${prismaBin}" migrate deploy --config "${configPath}"`, {
        env: { ...process.env, DATABASE_URL: scratchUrl() },
        stdio: "pipe",
      });

      owner = createPrismaClient({ connectionString: scratchUrl() });

      // Deliberately NOT installing org resolvers or RLS policies: this is the
      // single-URL, no-provision shape the fallback must handle under `off`.
      await owner.organization.deleteMany({ where: { id: "org_default" } });

      await owner.organization.create({ data: { id: ORG_A, name: "NoProv Org A" } });
      await owner.organization.create({ data: { id: ORG_B, name: "NoProv Org B" } });

      // Org A: a held EARN transaction (holdDays > 0) that the settlement sweep
      // must move from pendingBalance to the spendable balance.
      await owner.program.create({
        data: { id: PROG_SETTLE, name: "Settle Prog", organizationId: ORG_A, holdDays: 10 },
      });
      await owner.member.create({
        data: { id: MEMBER_SETTLE, programId: PROG_SETTLE, organizationId: ORG_A },
      });
      await owner.pointAccount.create({
        data: {
          id: ACCT_SETTLE,
          memberId: MEMBER_SETTLE,
          programId: PROG_SETTLE,
          organizationId: ORG_A,
          balance: 0,
          pendingBalance: 50,
          totalEarned: 50,
        },
      });
      await owner.pointTransaction.create({
        data: {
          accountId: ACCT_SETTLE,
          programId: PROG_SETTLE,
          organizationId: ORG_A,
          type: "EARN",
          amount: 50,
          balanceAfter: 50,
          source: "test:earn",
          idempotencyKey: `settle-${suffix}`,
          settledAt: null,
          availableAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        },
      });

      // Org B: an INACTIVITY program whose points are past the expiry anchor; the
      // expiry sweep must zero the balance.
      await owner.program.create({
        data: {
          id: PROG_EXPIRE,
          name: "Expire Prog",
          organizationId: ORG_B,
          expiryMode: "INACTIVITY",
          expiryMonths: 12,
          expiryChangedAt: new Date(Date.now() - 24 * 30 * 24 * 60 * 60 * 1000),
        },
      });
      await owner.member.create({
        data: { id: MEMBER_EXPIRE, programId: PROG_EXPIRE, organizationId: ORG_B },
      });
      await owner.pointAccount.create({
        data: {
          id: ACCT_EXPIRE,
          memberId: MEMBER_EXPIRE,
          programId: PROG_EXPIRE,
          organizationId: ORG_B,
          balance: 100,
        },
      });
    }, 60_000);

    afterAll(async () => {
      await owner?.$disconnect();
      await adminPrisma
        ?.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`)
        .catch(() => undefined);
      await adminPrisma?.$disconnect();
    }, 60_000);

    it("listOrganizationIds falls back to Program.organizationId when the resolver is not provisioned", async () => {
      const prev = process.env.TENANCY_RLS;
      process.env.TENANCY_RLS = "off";
      try {
        const ids = await listOrganizationIds(owner);
        expect(ids.sort()).toEqual([ORG_A, ORG_B].sort());
      } finally {
        if (prev === undefined) delete process.env.TENANCY_RLS;
        else process.env.TENANCY_RLS = prev;
      }
    });

    it("per-org sweeps process data under off without the resolver (settlement + expiry)", async () => {
      const prev = process.env.TENANCY_RLS;
      process.env.TENANCY_RLS = "off";
      try {
        const points = new PointsService(owner);
        let settled = 0;
        let expired = 0;
        const summary = await forEachOrganization(async (organizationId) => {
          const programs = await owner.program.findMany({
            where: { organizationId },
            select: { id: true },
          });
          for (const { id } of programs) {
            settled += await points.settlePending(id);
            expired += await points.expire(id);
          }
        }, owner);

        expect(summary).toEqual({ processed: 2, failed: [] });
        expect(settled).toBe(1);
        expect(expired).toBe(1);

        const settleAccount = await owner.pointAccount.findUniqueOrThrow({
          where: { id: ACCT_SETTLE },
        });
        expect(settleAccount.balance).toBe(50);
        expect(settleAccount.pendingBalance).toBe(0);

        const expireAccount = await owner.pointAccount.findUniqueOrThrow({
          where: { id: ACCT_EXPIRE },
        });
        expect(expireAccount.balance).toBe(0);
      } finally {
        if (prev === undefined) delete process.env.TENANCY_RLS;
        else process.env.TENANCY_RLS = prev;
      }
    });
  },
);
