import type { AdminRole } from "@loyaltyos/permissions";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../app.js";
import { createTestAdmin, deleteTestAdmin, mintPat } from "./helpers/test-admin.js";

// Personal access tokens (issue #48, PR B). A token is minted once by an admin
// session, shown exactly once, and thereafter acts as that admin with an
// effective role capped by the owner's current role. These tests exercise the
// full auth stack (session → PAT → admin-session-guard → RBAC).

let app: FastifyInstance;
let prisma: PrismaClient;

const suffix = Date.now().toString();
const programId = `prog_pat_${suffix}`;
const otherProgramId = `prog_pat_other_${suffix}`;

let superAdminCookie: string;
let operatorCookie: string;
let operatorMembershipId: string;

interface CreatedToken {
  id: string;
  token: string;
  prefix: string;
}

// Each login consumes a slot in the `/admin/login` rate limit (max 5/min, keyed
// by IP). Assign a unique remoteAddress per login so tests never trip the limit.
let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `10.21.${ipCounter}.1`;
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

async function createToken(cookie: string, role: AdminRole, name: string): Promise<CreatedToken> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/admin/tokens",
    headers: { cookie },
    payload: { name, role, days: 30 },
  });
  expect(res.statusCode).toBe(201);
  return res.json().data as CreatedToken;
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
  prisma = (await import("../db.js")).prisma;

  await prisma.program.create({
    data: { id: programId, name: `PAT ${suffix}`, organizationId: "org_default" },
  });
  await prisma.program.create({
    data: { id: otherProgramId, name: `PAT Other ${suffix}`, organizationId: "org_default" },
  });

  const password = `pw-${suffix}`;
  const superAdmin = await createTestAdmin(prisma, {
    email: `pat-super-${suffix}@loyaltyos.dev`,
    name: "PAT Super",
    password,
    role: "SUPER_ADMIN",
    programId,
  });
  superAdminCookie = await loginAs(superAdmin.admin.email, password);

  const operator = await createTestAdmin(prisma, {
    email: `pat-op-${suffix}@loyaltyos.dev`,
    name: "PAT Operator",
    password,
    role: "OPERATOR",
    programId,
  });
  operatorMembershipId = operator.membership.id;
  operatorCookie = await loginAs(operator.admin.email, password);
});

afterAll(async () => {
  await prisma.campaign.deleteMany({ where: { programId } }).catch(() => {});
  await prisma.auditLog
    .deleteMany({ where: { programId: { in: [programId, otherProgramId] } } })
    .catch(() => {});
  // Delete each admin's identity (User cascades membership + admin sessions) and
  // its AdminUser mirror before removing the programs they reference.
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

describe("PAT lifecycle (session-only)", () => {
  it("mints a token shown exactly once", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/tokens",
      headers: { cookie: superAdminCookie },
      payload: { name: `mint-${suffix}`, role: "ANALYST", days: 30 },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { data: { token: string; prefix: string; tokenHash?: string } };
    expect(body.data.token.startsWith("lopat_")).toBe(true);
    expect(body.data.prefix).toBe(body.data.token.slice("lopat_".length).slice(0, 8));
    expect(body.data.tokenHash).toBeUndefined();
  });

  it("lists prefix and metadata but never the raw token", async () => {
    const created = await createToken(superAdminCookie, "ANALYST", `list-${suffix}`);
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/tokens",
      headers: { cookie: superAdminCookie },
    });
    expect(res.statusCode).toBe(200);
    const { data } = res.json() as { data: Array<{ id: string; prefix: string; token?: string }> };
    const row = data.find((t) => t.id === created.id);
    expect(row).toBeDefined();
    expect(row?.prefix).toBe(created.prefix);
    expect(row?.token).toBeUndefined();
    expect(res.body).not.toContain(created.token);
  });

  it("revokes a token so it can no longer authenticate", async () => {
    const created = await createToken(superAdminCookie, "ANALYST", `revoke-${suffix}`);
    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/tokens/${created.id}`,
      headers: { cookie: superAdminCookie },
    });
    expect(del.statusCode).toBe(200);

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("PAT authentication", () => {
  it("authenticates an admin route", async () => {
    const created = await createToken(superAdminCookie, "OPERATOR", `auth-${suffix}`);
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it("rejects an unknown token with 401", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: "Bearer lopat_doesnotexist0000000000000000" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects an expired token with 401", async () => {
    const created = await createToken(superAdminCookie, "OPERATOR", `expired-${suffix}`);
    await prisma.personalAccessToken.update({
      where: { id: created.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects a token whose owner was deactivated with 401", async () => {
    const password = `pw-inactive-${suffix}`;
    const { admin, user } = await createTestAdmin(prisma, {
      email: `pat-inactive-${suffix}@loyaltyos.dev`,
      name: "PAT Inactive",
      password,
      role: "OPERATOR",
      programId,
    });
    const cookie = await loginAs(admin.email, password);
    const created = await createToken(cookie, "OPERATOR", `inactive-${suffix}`);

    await prisma.user.update({ where: { id: user.id }, data: { status: "DISABLED" } });

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("PAT lastUsedAt throttle", () => {
  it("refreshes lastUsedAt at most once a minute", async () => {
    const created = await createToken(superAdminCookie, "OPERATOR", `lastused-${suffix}`);

    const first = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(first.statusCode).toBe(200);
    const afterFirst = await prisma.personalAccessToken.findUnique({ where: { id: created.id } });
    expect(afterFirst?.lastUsedAt).not.toBeNull();

    const second = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(second.statusCode).toBe(200);
    const afterSecond = await prisma.personalAccessToken.findUnique({ where: { id: created.id } });
    expect(afterSecond?.lastUsedAt?.getTime()).toBe(afterFirst?.lastUsedAt?.getTime());
  });
});

describe("PAT role enforcement", () => {
  it("ANALYST token is read-only", async () => {
    const created = await createToken(superAdminCookie, "ANALYST", `analyst-${suffix}`);
    const read = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(read.statusCode).toBe(200);

    const write = await app.inject({
      method: "POST",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: `Bearer ${created.token}` },
      payload: { name: `analyst-blocked-${suffix}`, type: "BONUS_POINTS" },
    });
    expect(write.statusCode).toBe(403);
  });

  it("OPERATOR token may write", async () => {
    const created = await createToken(superAdminCookie, "OPERATOR", `operator-${suffix}`);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: `Bearer ${created.token}` },
      payload: { name: `operator-created-${suffix}`, type: "BONUS_POINTS" },
    });
    expect(res.statusCode).toBe(201);
  });

  it("a token may not out-rank its owner", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/tokens",
      headers: { cookie: operatorCookie },
      payload: { name: `outrank-${suffix}`, role: "SUPER_ADMIN", days: 30 },
    });
    expect(res.statusCode).toBe(403);
  });

  it("effective role is capped by the owner's current role", async () => {
    const created = await createToken(operatorCookie, "OPERATOR", `cap-${suffix}`);
    // Demote the owner's membership; the token must degrade with it.
    await prisma.organizationMembership.update({
      where: { id: operatorMembershipId },
      data: { role: "ANALYST" },
    });

    const write = await app.inject({
      method: "POST",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: `Bearer ${created.token}` },
      payload: { name: `cap-blocked-${suffix}`, type: "BONUS_POINTS" },
    });
    expect(write.statusCode).toBe(403);
  });
});

describe("a PAT cannot manage tokens or its owner", () => {
  it("cannot list tokens", async () => {
    const created = await createToken(superAdminCookie, "OPERATOR", `no-list-${suffix}`);
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/tokens",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it("cannot create tokens", async () => {
    const created = await createToken(superAdminCookie, "OPERATOR", `no-create-${suffix}`);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/tokens",
      headers: { authorization: `Bearer ${created.token}` },
      payload: { name: `nested-${suffix}`, role: "ANALYST", days: 30 },
    });
    expect(res.statusCode).toBe(403);
  });

  it("cannot revoke tokens", async () => {
    const created = await createToken(superAdminCookie, "OPERATOR", `no-revoke-${suffix}`);
    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/tokens/${created.id}`,
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it("cannot update its owner's profile (/admin/me)", async () => {
    const created = await createToken(superAdminCookie, "OPERATOR", `no-me-${suffix}`);
    const res = await app.inject({
      method: "PATCH",
      url: "/api/v1/admin/me",
      headers: { authorization: `Bearer ${created.token}` },
      payload: { name: "Hijacked" },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("PAT tenant isolation", () => {
  it("rejects a cross-tenant X-Program-Id with 403", async () => {
    const created = await createToken(superAdminCookie, "OPERATOR", `tenant-${suffix}`);
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: {
        authorization: `Bearer ${created.token}`,
        "x-program-id": otherProgramId,
      },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("no tokenHash leaks from /admin/tokens", () => {
  it("POST response carries the raw token but never tokenHash", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/tokens",
      headers: { cookie: superAdminCookie },
      payload: { name: `nohash-post-${suffix}`, role: "ANALYST", days: 30 },
    });
    expect(res.statusCode).toBe(201);
    const data = res.json().data as { token: string; tokenHash?: string };
    expect(data.token.startsWith("lopat_")).toBe(true);
    expect(data.tokenHash).toBeUndefined();
    expect(res.body).not.toContain("tokenHash");
  });

  it("GET response never includes tokenHash", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/tokens",
      headers: { cookie: superAdminCookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("tokenHash");
  });

  it("DELETE returns { id, revoked } and never tokenHash (idempotent on re-revoke)", async () => {
    const created = await createToken(superAdminCookie, "ANALYST", `nohash-del-${suffix}`);

    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/tokens/${created.id}`,
      headers: { cookie: superAdminCookie },
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ data: { id: created.id, revoked: true } });
    expect(del.body).not.toContain("tokenHash");

    const delAgain = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/tokens/${created.id}`,
      headers: { cookie: superAdminCookie },
    });
    expect(delAgain.statusCode).toBe(200);
    expect(delAgain.json()).toEqual({ data: { id: created.id, revoked: false } });
    expect(delAgain.body).not.toContain("tokenHash");
  });
});

describe("DELETE /admin/tokens authorization", () => {
  it("returns 403 when a program-limited SUPER_ADMIN revokes a token in another program of the same org", async () => {
    const password = `pw-other-${suffix}`;
    const { admin: otherAdmin } = await createTestAdmin(prisma, {
      email: `pat-other-${suffix}@loyaltyos.dev`,
      name: "PAT Other Admin",
      password,
      role: "SUPER_ADMIN",
      programId: otherProgramId,
    });
    const otherCookie = await loginAs(otherAdmin.email, password);
    const created = await createToken(otherCookie, "ANALYST", `other-program-${suffix}`);

    // superAdmin's membership is program-limited (programIds = [programId]), so a
    // token scoped to [otherProgramId] is out of scope — same org, so 403 not 404.
    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/tokens/${created.id}`,
      headers: { cookie: superAdminCookie },
    });
    expect(res.statusCode).toBe(403);
  });

  it("returns 404 for a token owned by another organization", async () => {
    const orgId = `org_pat_other_${suffix}`;
    const crossProgramId = `prog_pat_cross_${suffix}`;
    await prisma.organization.create({ data: { id: orgId, name: `PAT Other Org ${suffix}` } });
    await prisma.program.create({
      data: { id: crossProgramId, name: `PAT Cross ${suffix}`, organizationId: orgId },
    });

    const email = `pat-cross-${suffix}@loyaltyos.dev`;
    const { user, admin } = await createTestAdmin(prisma, {
      email,
      name: "PAT Cross Admin",
      password: "pw-cross",
      role: "SUPER_ADMIN",
      programId: crossProgramId,
    });
    // createTestAdmin binds the membership to org_default; add a second membership
    // in the cross org and mint a token against it so the token lives in another org.
    const crossMembership = await prisma.organizationMembership.create({
      data: {
        userId: user.id,
        organizationId: orgId,
        role: "SUPER_ADMIN",
        programIds: [crossProgramId],
        status: "ACTIVE",
      },
    });
    await mintPat(prisma, {
      membershipId: crossMembership.id,
      adminUserId: admin.id,
      role: "SUPER_ADMIN",
    });
    const pat = await prisma.personalAccessToken.findFirstOrThrow({
      where: { membershipId: crossMembership.id },
    });

    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/tokens/${pat.id}`,
      headers: { cookie: superAdminCookie },
    });
    expect(res.statusCode).toBe(404);

    await deleteTestAdmin(prisma, email);
    await prisma.program.deleteMany({ where: { id: crossProgramId } }).catch(() => {});
    await prisma.organization.deleteMany({ where: { id: orgId } }).catch(() => {});
  });

  it("returns 403 when a non-SUPER_ADMIN revokes another admin's token in the same program", async () => {
    // A prior test demoted the operator to ANALYST; restore them to OPERATOR so
    // the scenario is a same-program peer (still not SUPER_ADMIN).
    await prisma.organizationMembership.update({
      where: { id: operatorMembershipId },
      data: { role: "OPERATOR" },
    });
    const created = await createToken(superAdminCookie, "ANALYST", `other-admin-${suffix}`);

    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/tokens/${created.id}`,
      headers: { cookie: operatorCookie },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("PAT membership binding (PR 8)", () => {
  it("a disabled membership blocks the next PAT request with 401", async () => {
    const password = `pw-mem-${suffix}`;
    const { admin, membership } = await createTestAdmin(prisma, {
      email: `pat-mem-${suffix}@loyaltyos.dev`,
      name: "PAT Membership",
      password,
      role: "OPERATOR",
      programId,
    });
    const cookie = await loginAs(admin.email, password);
    const created = await createToken(cookie, "OPERATOR", `mem-${suffix}`);

    await prisma.organizationMembership.update({
      where: { id: membership.id },
      data: { status: "DISABLED" },
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it("a PAT without X-Program-Id defaults to the owner's AdminUser program, not the first scoped program", async () => {
    const password = `pw-default-${suffix}`;
    const { admin, membership } = await createTestAdmin(prisma, {
      email: `pat-default-${suffix}@loyaltyos.dev`,
      name: "PAT Default",
      password,
      role: "OPERATOR",
      programId,
    });
    // Expand scope to two programs, listing the *other* program first, while the
    // AdminUser mirror keeps pointing at `programId`.
    await prisma.organizationMembership.update({
      where: { id: membership.id },
      data: { programIds: [otherProgramId, programId] },
    });

    const cookie = await loginAs(admin.email, password);
    const created = await createToken(cookie, "OPERATOR", `default-${suffix}`);

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/me",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.programId).toBe(programId);
  });

  it("the same PAT authenticates in both user and legacy modes", async () => {
    const created = await createToken(superAdminCookie, "OPERATOR", `dual-${suffix}`);

    const userRes = await app.inject({
      method: "GET",
      url: "/api/v1/admin/me",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(userRes.statusCode).toBe(200);
    expect(userRes.json().data.programId).toBe(programId);

    process.env.TENANCY_ADMIN_AUTH = "legacy";
    try {
      const legacyRes = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { authorization: `Bearer ${created.token}` },
      });
      expect(legacyRes.statusCode).toBe(200);
      expect(legacyRes.json().data.programId).toBe(programId);
    } finally {
      process.env.TENANCY_ADMIN_AUTH = "user";
    }
  });

  it("keeps patId and actorId after the membership (and its PAT) are cascade-deleted", async () => {
    const email = `pat-audit-${suffix}@loyaltyos.dev`;
    const { user, admin, membership } = await createTestAdmin(prisma, {
      email,
      name: "PAT Audit",
      password: "pw-audit",
      role: "OPERATOR",
      programId,
    });
    await mintPat(prisma, {
      membershipId: membership.id,
      adminUserId: admin.id,
      role: "OPERATOR",
    });
    const pat = await prisma.personalAccessToken.findFirstOrThrow({
      where: { membershipId: membership.id },
    });

    // Simulate the audit row a PAT request writes: the auth plugin sets
    // actor.patId = token.id and actor.id = membership.userId, and audit() records
    // both (patId as plain text, no FK).
    await prisma.auditLog.create({
      data: {
        programId,
        organizationId: "org_default",
        actorType: "ADMIN_USER",
        actorId: user.id,
        adminUserId: admin.id,
        patId: pat.id,
        action: "OTHER",
        entityType: "personal_access_token",
        entityId: pat.id,
      },
    });

    // Deleting the membership cascades to the PAT (onDelete: Cascade)...
    await prisma.organizationMembership.delete({ where: { id: membership.id } });
    expect(await prisma.personalAccessToken.findUnique({ where: { id: pat.id } })).toBeNull();

    // ...but the audit row survives with its plain-text patId and the User.id actor.
    const row = await prisma.auditLog.findFirstOrThrow({ where: { patId: pat.id } });
    expect(row.actorId).toBe(user.id);
    expect(row.patId).toBe(pat.id);

    await deleteTestAdmin(prisma, email);
  });
});

describe("PAT scope for SUPER_ADMIN (PR 8)", () => {
  it("a whole-org SUPER_ADMIN can revoke a token in another program of the same org", async () => {
    const password = `pw-whole-${suffix}`;
    const { admin: wholeAdmin, membership: wholeMembership } = await createTestAdmin(prisma, {
      email: `pat-whole-${suffix}@loyaltyos.dev`,
      name: "PAT Whole",
      password,
      role: "SUPER_ADMIN",
      programId,
    });
    await prisma.organizationMembership.update({
      where: { id: wholeMembership.id },
      data: { programIds: [] },
    });
    const wholeCookie = await loginAs(wholeAdmin.email, password);

    const { admin: otherAdmin } = await createTestAdmin(prisma, {
      email: `pat-whole-other-${suffix}@loyaltyos.dev`,
      name: "PAT Whole Other",
      password: "pw-whole-other",
      role: "OPERATOR",
      programId: otherProgramId,
    });
    const otherCookie = await loginAs(otherAdmin.email, "pw-whole-other");
    const created = await createToken(otherCookie, "OPERATOR", `whole-other-${suffix}`);

    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/tokens/${created.id}`,
      headers: { cookie: wholeCookie },
    });
    expect(res.statusCode).toBe(200);
  });

  it("a program-limited SUPER_ADMIN cannot revoke a whole-org membership's token", async () => {
    const password = `pw-whole2-${suffix}`;
    const { admin: wholeAdmin, membership: wholeMembership } = await createTestAdmin(prisma, {
      email: `pat-whole2-${suffix}@loyaltyos.dev`,
      name: "PAT Whole 2",
      password,
      role: "OPERATOR",
      programId,
    });
    await prisma.organizationMembership.update({
      where: { id: wholeMembership.id },
      data: { programIds: [] },
    });
    const wholeCookie = await loginAs(wholeAdmin.email, password);
    const created = await createToken(wholeCookie, "OPERATOR", `whole2-${suffix}`);

    // superAdmin's membership is program-limited (programIds = [programId]); it
    // must not revoke a token owned by a whole-org membership (empty programIds).
    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/tokens/${created.id}`,
      headers: { cookie: superAdminCookie },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("GET /admin/tokens org scoping (PR 8 fix)", () => {
  it("a non-SUPER_ADMIN with tokens in two orgs lists only the active-org tokens", async () => {
    const orgId = `org_pat_list_${suffix}`;
    const crossProgramId = `prog_pat_list_${suffix}`;
    await prisma.organization.create({ data: { id: orgId, name: `PAT List Org ${suffix}` } });
    await prisma.program.create({
      data: { id: crossProgramId, name: `PAT List Cross ${suffix}`, organizationId: orgId },
    });

    const email = `pat-list-${suffix}@loyaltyos.dev`;
    const password = "pw-list";
    const { user, admin } = await createTestAdmin(prisma, {
      email,
      name: "PAT List Admin",
      password,
      role: "OPERATOR",
      programId,
    });

    // Token bound to the default (active) org membership.
    const defaultMembership = await prisma.organizationMembership.findUniqueOrThrow({
      where: { userId_organizationId: { userId: user.id, organizationId: "org_default" } },
    });
    await mintPat(prisma, {
      membershipId: defaultMembership.id,
      adminUserId: admin.id,
      role: "OPERATOR",
    });
    const defaultPat = await prisma.personalAccessToken.findFirstOrThrow({
      where: { membershipId: defaultMembership.id },
    });

    // Token bound to a second membership in another org.
    const crossMembership = await prisma.organizationMembership.create({
      data: {
        userId: user.id,
        organizationId: orgId,
        role: "OPERATOR",
        programIds: [crossProgramId],
        status: "ACTIVE",
      },
    });
    await mintPat(prisma, {
      membershipId: crossMembership.id,
      adminUserId: admin.id,
      role: "OPERATOR",
    });
    const crossPat = await prisma.personalAccessToken.findFirstOrThrow({
      where: { membershipId: crossMembership.id },
    });

    const cookie = await loginAs(email, password);
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/tokens",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const { data } = res.json() as { data: Array<{ id: string }> };
    const ids = data.map((t) => t.id);
    expect(ids).toContain(defaultPat.id);
    expect(ids).not.toContain(crossPat.id);

    await deleteTestAdmin(prisma, email);
    await prisma.program.deleteMany({ where: { id: crossProgramId } }).catch(() => {});
    await prisma.organization.deleteMany({ where: { id: orgId } }).catch(() => {});
  });
});

describe("PAT on non-admin and member routes", () => {
  it("ANALYST token is 403 on POST /events", async () => {
    const created = await createToken(superAdminCookie, "ANALYST", `analyst-events-${suffix}`);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/events",
      headers: { authorization: `Bearer ${created.token}` },
      payload: { type: "purchase" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("ANALYST token is 403 on POST /members", async () => {
    const created = await createToken(superAdminCookie, "ANALYST", `analyst-members-${suffix}`);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/members",
      headers: { authorization: `Bearer ${created.token}` },
      payload: { email: `pat-member-${suffix}@example.com` },
    });
    expect(res.statusCode).toBe(403);
  });

  it("a PAT cannot be used on member (portal) routes", async () => {
    const created = await createToken(superAdminCookie, "OPERATOR", `member-route-${suffix}`);
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/members/me",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.statusCode).toBe(401);
  });
});
