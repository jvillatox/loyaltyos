import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../app.js";
import { hashToken } from "../lib/personal-access-token.js";
import { createTestAdmin, deleteTestAdmin, mintApiKey, mintPat } from "./helpers/test-admin.js";

// API key management (issue #97). Create/list/rotate/revoke SERVER and CLIENT
// keys scoped to the active program, with in-place rotation and an optional
// grace window. These tests exercise the full stack: session → admin-session
// guard → RBAC, plus API-key auth with the previous-key fallback.

let app: FastifyInstance;
let prisma: PrismaClient;

const suffix = Date.now().toString();
const programId = `prog_apikey_${suffix}`;
const otherProgramId = `prog_apikey_other_${suffix}`;

let superAdminCookie: string;
let operatorCookie: string;
let superAdminMembershipId: string;

interface CreatedKey {
  id: string;
  token: string;
  prefix: string;
}

interface RotatedKey extends CreatedKey {
  previousKeyExpiresAt: string | null;
}

let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `10.31.${ipCounter}.1`;
}

async function loginAs(email: string, password: string): Promise<string> {
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/admin/login",
    remoteAddress: nextIp(),
    payload: { email, password },
  });
  expect(login.statusCode).toBe(200);
  const c = login.cookies.find((x) => x.name === "loyaltyos_admin_session");
  return `${c?.name}=${c?.value}`;
}

async function createKey(
  cookie: string,
  name: string,
  scope: "SERVER" | "CLIENT" = "SERVER",
): Promise<CreatedKey> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/admin/api-keys",
    headers: { cookie },
    payload: { name, scope },
  });
  expect(res.statusCode).toBe(201);
  return res.json().data as CreatedKey;
}

async function rotateKey(
  cookie: string,
  id: string,
  mode: "immediate" | "grace",
  graceHours?: number,
): Promise<RotatedKey> {
  const res = await app.inject({
    method: "POST",
    url: `/api/v1/admin/api-keys/${id}/rotate`,
    headers: { cookie },
    payload: { mode, graceHours },
  });
  expect(res.statusCode).toBe(200);
  return res.json().data as RotatedKey;
}

// `GET /api/v1/rewards` allows every principal (routePolicy "ALL"), so it is a
// stable read probe for both SERVER and CLIENT API keys.
function apiKeyProbe(token: string) {
  return app.inject({
    method: "GET",
    url: "/api/v1/rewards",
    headers: { "x-api-key": token },
  });
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
  prisma = (await import("../db.js")).prisma;

  await prisma.program.create({
    data: { id: programId, name: `API Key ${suffix}`, organizationId: "org_default" },
  });
  await prisma.program.create({
    data: { id: otherProgramId, name: `API Key Other ${suffix}`, organizationId: "org_default" },
  });

  const password = `pw-${suffix}`;
  const superAdmin = await createTestAdmin(prisma, {
    email: `apikey-super-${suffix}@loyaltyos.dev`,
    name: "API Key Super",
    password,
    role: "SUPER_ADMIN",
    programId,
  });
  superAdminMembershipId = superAdmin.membership.id;
  superAdminCookie = await loginAs(superAdmin.admin.email, password);

  const operator = await createTestAdmin(prisma, {
    email: `apikey-op-${suffix}@loyaltyos.dev`,
    name: "API Key Operator",
    password,
    role: "OPERATOR",
    programId,
  });
  operatorCookie = await loginAs(operator.admin.email, password);
});

afterAll(async () => {
  await prisma.apiKey.deleteMany({ where: { programId: { in: [programId, otherProgramId] } } });
  await prisma.auditLog
    .deleteMany({ where: { programId: { in: [programId, otherProgramId] } } })
    .catch(() => {});
  const admins = await prisma.adminUser.findMany({
    where: { programId: { in: [programId, otherProgramId] } },
    select: { email: true },
  });
  for (const { email } of admins) {
    await deleteTestAdmin(prisma, email);
  }
  await prisma.program
    .deleteMany({ where: { id: { in: [programId, otherProgramId] } } })
    .catch(() => {});
  await app.close();
});

describe("API key lifecycle", () => {
  it("creates an opaque key shown once and never listed in the clear", async () => {
    const created = await createKey(superAdminCookie, `create-${suffix}`);
    expect(created.token.startsWith("loak_")).toBe(true);

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/api-keys",
      headers: { cookie: superAdminCookie },
    });
    expect(res.statusCode).toBe(200);
    const { data } = res.json() as { data: Array<{ id: string; prefix: string; token?: string }> };
    const row = data.find((k) => k.id === created.id);
    expect(row).toBeDefined();
    expect(row?.prefix).toBe(created.prefix);
    expect(row?.token).toBeUndefined();
    expect(res.body).not.toContain(created.token);
    expect(res.body).not.toContain("keyHash");
  });

  it("lists only the active program's keys", async () => {
    const own = await createKey(superAdminCookie, `own-${suffix}`);
    const other = await mintApiKey(prisma, {
      programId: otherProgramId,
      scope: "SERVER",
      name: `other-${suffix}`,
    });
    const otherRow = await prisma.apiKey.findFirstOrThrow({
      where: { keyHash: hashToken(other) },
      select: { id: true },
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/api-keys",
      headers: { cookie: superAdminCookie },
    });
    expect(res.statusCode).toBe(200);
    const { data } = res.json() as { data: Array<{ id: string }> };
    const ids = data.map((k) => k.id);
    expect(ids).toContain(own.id);
    expect(ids).not.toContain(otherRow.id);
  });

  it("rejects a past expiresAt with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/api-keys",
      headers: { cookie: superAdminCookie },
      payload: {
        name: `past-${suffix}`,
        scope: "SERVER",
        expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
      },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("API key rotation", () => {
  it("grace keeps the previous key valid until the window closes", async () => {
    const created = await createKey(superAdminCookie, `grace-${suffix}`);
    const rotated = await rotateKey(superAdminCookie, created.id, "grace", 24);

    expect((await apiKeyProbe(created.token)).statusCode).toBe(200);
    expect((await apiKeyProbe(rotated.token)).statusCode).toBe(200);
    expect(rotated.previousKeyExpiresAt).not.toBeNull();

    await prisma.apiKey.update({
      where: { id: created.id },
      data: { previousKeyExpiresAt: new Date(Date.now() - 1000) },
    });
    expect((await apiKeyProbe(created.token)).statusCode).toBe(401);
    expect((await apiKeyProbe(rotated.token)).statusCode).toBe(200);
  });

  it("immediate invalidates the previous key instantly", async () => {
    const created = await createKey(superAdminCookie, `immediate-${suffix}`);
    const rotated = await rotateKey(superAdminCookie, created.id, "immediate");

    expect(rotated.previousKeyExpiresAt).toBeNull();
    expect((await apiKeyProbe(created.token)).statusCode).toBe(401);
    expect((await apiKeyProbe(rotated.token)).statusCode).toBe(200);
  });

  it("revoke invalidates both the current and previous keys", async () => {
    const created = await createKey(superAdminCookie, `revoke-${suffix}`);
    const rotated = await rotateKey(superAdminCookie, created.id, "grace", 24);
    expect((await apiKeyProbe(rotated.token)).statusCode).toBe(200);

    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/api-keys/${created.id}`,
      headers: { cookie: superAdminCookie },
    });
    expect(del.statusCode).toBe(200);

    expect((await apiKeyProbe(created.token)).statusCode).toBe(401);
    expect((await apiKeyProbe(rotated.token)).statusCode).toBe(401);
  });

  it("rotating again during an active window replaces the previous key", async () => {
    const created = await createKey(superAdminCookie, `replace-${suffix}`);
    const first = await rotateKey(superAdminCookie, created.id, "grace", 24);
    const second = await rotateKey(superAdminCookie, created.id, "grace", 24);

    expect((await apiKeyProbe(created.token)).statusCode).toBe(401);
    expect((await apiKeyProbe(first.token)).statusCode).toBe(200);
    expect((await apiKeyProbe(second.token)).statusCode).toBe(200);
  });

  it("rotating a revoked key returns 409 and mints no secret", async () => {
    const created = await createKey(superAdminCookie, `revoked-rotate-${suffix}`);

    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/api-keys/${created.id}`,
      headers: { cookie: superAdminCookie },
    });
    expect(del.statusCode).toBe(200);

    const rotate = await app.inject({
      method: "POST",
      url: `/api/v1/admin/api-keys/${created.id}/rotate`,
      headers: { cookie: superAdminCookie },
      payload: { mode: "immediate" },
    });
    expect(rotate.statusCode).toBe(409);
    expect(rotate.body).not.toContain("token");
  });
});

describe("API key authorization", () => {
  it("a PAT cannot manage API keys", async () => {
    const pat = await mintPat(prisma, {
      membershipId: superAdminMembershipId,
      role: "SUPER_ADMIN",
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/api-keys",
      headers: { authorization: `Bearer ${pat}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it("an API key cannot manage API keys (deny-by-default)", async () => {
    const key = await mintApiKey(prisma, { programId, scope: "SERVER", name: `self-${suffix}` });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/api-keys",
      headers: { "x-api-key": key },
    });
    expect(res.statusCode).toBe(403);
  });

  it("rotate/revoke return 404 for a key in another program", async () => {
    await mintApiKey(prisma, {
      programId: otherProgramId,
      scope: "SERVER",
      name: `cross-${suffix}`,
    });
    const row = await prisma.apiKey.findFirstOrThrow({
      where: { programId: otherProgramId },
      select: { id: true },
    });

    const rotate = await app.inject({
      method: "POST",
      url: `/api/v1/admin/api-keys/${row.id}/rotate`,
      headers: { cookie: superAdminCookie },
      payload: { mode: "immediate" },
    });
    expect(rotate.statusCode).toBe(404);

    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/api-keys/${row.id}`,
      headers: { cookie: superAdminCookie },
    });
    expect(del.statusCode).toBe(404);
  });

  it("an OPERATOR may manage keys (apiKeys.write is OPERATOR_PLUS)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/api-keys",
      headers: { cookie: operatorCookie },
      payload: { name: `op-${suffix}`, scope: "CLIENT" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.token.startsWith("loak_")).toBe(true);
  });

  it("an OPERATOR cannot create a SERVER key", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/api-keys",
      headers: { cookie: operatorCookie },
      payload: { name: `op-server-${suffix}`, scope: "SERVER" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("an OPERATOR cannot rotate or revoke a SERVER key", async () => {
    const created = await createKey(superAdminCookie, `server-guard-${suffix}`);

    const rotate = await app.inject({
      method: "POST",
      url: `/api/v1/admin/api-keys/${created.id}/rotate`,
      headers: { cookie: operatorCookie },
      payload: { mode: "immediate" },
    });
    expect(rotate.statusCode).toBe(403);

    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/api-keys/${created.id}`,
      headers: { cookie: operatorCookie },
    });
    expect(del.statusCode).toBe(403);
  });

  it("a SUPER_ADMIN can create and rotate a SERVER key", async () => {
    const created = await createKey(superAdminCookie, `server-admin-${suffix}`);
    expect(created.token.startsWith("loak_")).toBe(true);
    const rotated = await rotateKey(superAdminCookie, created.id, "immediate");
    expect(rotated.token.startsWith("loak_")).toBe(true);
  });
});
