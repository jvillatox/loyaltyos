import { randomUUID } from "node:crypto";

import type { PrismaClient } from "@loyaltyos/db";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../app.js";
import { apiKeyPrefix, hashToken } from "../lib/personal-access-token.js";

// Prototype A tenancy (docs/design/tenancy.md §6) — commit-time failure. The
// ambient transaction defers the COMMIT to `onSend`, so a violation that Postgres
// only detects at COMMIT (a DEFERRABLE INITIALLY DEFERRED composite FK) must be
// surfaced to the client as an error — never a 201/200 — and write nothing.
//
// The vector: a member whose `organizationId` is NULL. MATCH SIMPLE lets its own
// `Member_programId_organizationId_fkey` pass (a NULL column skips the check), but
// an Event that references it with a real org trips `Event_memberId_organizationId_fkey`
// at COMMIT only. The handler therefore returns 201, and only the deferred commit
// reveals the violation.

let app: FastifyInstance;
let prisma: PrismaClient;

const suffix = randomUUID().slice(0, 8);
const ORG = `org_cf_${suffix}`;
const PROG = `prog_cf_${suffix}`;
const KEY = `cfkey_${suffix}`;

let validMemberId = "";
let orphanMemberId = "";

const dbUrl =
  process.env.TEST_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (process.env.CI === "true" && !dbUrl) {
  throw new Error(
    "A database URL is required in CI (ambient-tx commit-failure must not be skipped)",
  );
}

describe.skipIf(!dbUrl)("ambient transaction commit failure (deferred FK)", () => {
  const prevRls = process.env.TENANCY_RLS;

  beforeAll(async () => {
    process.env.TENANCY_RLS = "audit";
    app = await buildApp({ logger: false });
    await app.ready();
    prisma = (await import("../db.js")).prisma;

    await prisma.organization.create({
      data: { id: ORG, name: `CommitFail ${suffix}` },
    });
    await prisma.program.create({
      data: { id: PROG, name: `CommitFail ${suffix}`, organizationId: ORG },
    });
    await prisma.apiKey.create({
      data: {
        programId: PROG,
        keyHash: hashToken(KEY),
        prefix: apiKeyPrefix(KEY),
        scope: "SERVER",
      },
    });

    const valid = await prisma.member.create({
      data: { email: `cf-valid-${suffix}@loyaltyos.dev`, programId: PROG, organizationId: ORG },
    });
    validMemberId = valid.id;

    const orphan = await prisma.member.create({
      data: { email: `cf-orphan-${suffix}@loyaltyos.dev`, programId: PROG, organizationId: null },
    });
    orphanMemberId = orphan.id;
  });

  afterAll(async () => {
    await prisma.event.deleteMany({ where: { programId: PROG } }).catch(() => {});
    await prisma.pointTransaction
      .deleteMany({ where: { account: { memberId: { in: [validMemberId, orphanMemberId] } } } })
      .catch(() => {});
    await prisma.pointAccount
      .deleteMany({ where: { memberId: { in: [validMemberId, orphanMemberId] } } })
      .catch(() => {});
    await prisma.member.deleteMany({ where: { programId: PROG } }).catch(() => {});
    await prisma.apiKey.deleteMany({ where: { programId: PROG } }).catch(() => {});
    await prisma.program.deleteMany({ where: { id: PROG } }).catch(() => {});
    await prisma.organization.deleteMany({ where: { id: ORG } }).catch(() => {});
    await app.close();
    if (prevRls === undefined) delete process.env.TENANCY_RLS;
    else process.env.TENANCY_RLS = prevRls;
  });

  const headers = { "x-api-key": KEY, "x-program-id": PROG };

  it("a consistent event commits and returns 201", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/events",
      headers: { ...headers, "idempotency-key": `ok-${suffix}` },
      payload: { type: "page_view", memberId: validMemberId },
    });
    expect(res.statusCode).toBe(201);
  });

  it("a commit-time FK violation returns an error and writes nothing", async () => {
    const key = `fail-${suffix}`;
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/events",
      headers: { ...headers, "idempotency-key": key },
      payload: { type: "page_view", memberId: orphanMemberId },
    });

    // The handler returns 201, but the deferred commit fails in `onSend`; Fastify
    // turns that into a 500. The client must never see a 2xx here.
    expect(res.statusCode).toBe(500);
    expect(res.statusCode).not.toBe(201);
    expect(res.statusCode).not.toBe(200);

    // Nothing was written — the event rolled back with the transaction.
    expect(await prisma.event.count({ where: { idempotencyKey: key } })).toBe(0);
  });
});
