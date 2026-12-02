import { hashPassword } from "@loyaltyos/core";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { buildApp } from "../app.js";
import { DEFAULT_ORG_ID } from "../lib/tenancy-users.js";
import { createTestAdmin, deleteTestAdmin, mintPat } from "./helpers/test-admin.js";

// PR 7 — auth now reads the tenancy identity root (docs/design/tenancy.md §7).
// These tests prove `POST /admin/login` authenticates against `User.passwordHash`
// (not the AdminUser mirror), the role + program scope come from the active
// `OrganizationMembership`, a user can switch org/program (persisting the choice
// on the session), deactivating a User/membership blocks the *next* request, a
// cross-program `X-Program-Id` is rejected, a PAT cannot switch org, and the
// `TENANCY_ADMIN_AUTH=legacy` rollback mode still logs in while org endpoints
// return 404. Actual row-level isolation under `TENANCY_RLS=enforce` is covered
// separately in tenancy-rls.db.test.ts.

let app: FastifyInstance;
let prisma: PrismaClient;

const suffix = Date.now().toString();
const programAId = `prog_taa_${suffix}`;
const programBId = `prog_taa_b_${suffix}`;
const orgTwoId = `org_taa_two_${suffix}`;
const programTwoId = `prog_taa_two_${suffix}`;

// Each login consumes a slot in the `/admin/login` rate limit (max 5/min, keyed
// by IP). Assign a unique remoteAddress per login so tests never trip the limit.
let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `10.20.${ipCounter}.1`;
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

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
  prisma = (await import("../db.js")).prisma;

  await prisma.organization.create({
    data: { id: orgTwoId, name: `TAA Org Two ${suffix}` },
  });
  await prisma.program.create({
    data: { id: programAId, name: `TAA Program A ${suffix}`, organizationId: DEFAULT_ORG_ID },
  });
  await prisma.program.create({
    data: { id: programBId, name: `TAA Program B ${suffix}`, organizationId: DEFAULT_ORG_ID },
  });
  await prisma.program.create({
    data: { id: programTwoId, name: `TAA Program Two ${suffix}`, organizationId: orgTwoId },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  // FK-safe order: audit logs (composite FK on programId) and campaigns first,
  // then the programs, then the second organization.
  await prisma.auditLog
    .deleteMany({ where: { programId: { in: [programAId, programBId, programTwoId] } } })
    .catch(() => {});
  await prisma.campaign
    .deleteMany({ where: { programId: { in: [programAId, programBId, programTwoId] } } })
    .catch(() => {});
  await prisma.program
    .deleteMany({ where: { id: { in: [programAId, programBId, programTwoId] } } })
    .catch(() => {});
  await prisma.organization.deleteMany({ where: { id: orgTwoId } }).catch(() => {});
  await app.close();
});

describe("login reads the identity User", () => {
  it("authenticates against User.passwordHash, not the AdminUser mirror", async () => {
    const email = `taa-userhash-${suffix}@loyaltyos.dev`;
    const { user } = await createTestAdmin(prisma, {
      email,
      password: "original-pw",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      // Rewrite only the User's password hash; the AdminUser mirror keeps the
      // original. A login against the mirror would accept "original-pw".
      await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: await hashPassword("new-pw") },
      });

      const stale = await app.inject({
        method: "POST",
        url: "/api/v1/admin/login",
        remoteAddress: nextIp(),
        payload: { email, password: "original-pw" },
      });
      expect(stale.statusCode).toBe(401);

      const fresh = await app.inject({
        method: "POST",
        url: "/api/v1/admin/login",
        remoteAddress: nextIp(),
        payload: { email, password: "new-pw" },
      });
      expect(fresh.statusCode).toBe(200);
      expect(fresh.json().data.admin.email).toBe(email);

      // The session belongs to the User (not the AdminUser id).
      const session = await prisma.adminSession.findFirst({ where: { userId: user.id } });
      expect(session).not.toBeNull();
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("resolves the role from the active membership", async () => {
    const email = `taa-role-${suffix}@loyaltyos.dev`;
    const { membership } = await createTestAdmin(prisma, {
      email,
      password: "pw-role",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      await prisma.organizationMembership.update({
        where: { id: membership.id },
        data: { role: "SUPER_ADMIN" },
      });

      const res = await app.inject({
        method: "POST",
        url: "/api/v1/admin/login",
        remoteAddress: nextIp(),
        payload: { email, password: "pw-role" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.admin.role).toBe("SUPER_ADMIN");
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("rejects a disabled User at login", async () => {
    const email = `taa-disabled-login-${suffix}@loyaltyos.dev`;
    const { user } = await createTestAdmin(prisma, {
      email,
      password: "pw-disabled",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      await prisma.user.update({ where: { id: user.id }, data: { status: "DISABLED" } });
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/admin/login",
        remoteAddress: nextIp(),
        payload: { email, password: "pw-disabled" },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});

describe("per-request verification (no cached role/status)", () => {
  it("a disabled membership blocks the next request", async () => {
    const email = `taa-disabled-req-${suffix}@loyaltyos.dev`;
    const { membership } = await createTestAdmin(prisma, {
      email,
      password: "pw-req",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const cookie = await loginAs(email, "pw-req");
      const before = await app.inject({
        method: "GET",
        url: "/api/v1/admin/campaigns",
        headers: { cookie },
      });
      expect(before.statusCode).toBe(200);

      await prisma.organizationMembership.update({
        where: { id: membership.id },
        data: { status: "DISABLED" },
      });

      const after = await app.inject({
        method: "GET",
        url: "/api/v1/admin/campaigns",
        headers: { cookie },
      });
      expect(after.statusCode).toBe(401);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("a role change takes effect on the next request", async () => {
    const email = `taa-demote-${suffix}@loyaltyos.dev`;
    const { membership } = await createTestAdmin(prisma, {
      email,
      password: "pw-demote",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const cookie = await loginAs(email, "pw-demote");
      const before = await app.inject({
        method: "POST",
        url: "/api/v1/admin/campaigns",
        headers: { cookie },
        payload: { name: `taa-campaign-${suffix}`, type: "BONUS_POINTS" },
      });
      expect(before.statusCode).toBe(201);

      await prisma.organizationMembership.update({
        where: { id: membership.id },
        data: { role: "ANALYST" },
      });

      const after = await app.inject({
        method: "POST",
        url: "/api/v1/admin/campaigns",
        headers: { cookie },
        payload: { name: `taa-campaign-denied-${suffix}`, type: "BONUS_POINTS" },
      });
      expect(after.statusCode).toBe(403);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});

describe("org/program selection", () => {
  it("defaults to the legacy AdminUser's org and switches to a second membership", async () => {
    const email = `taa-switch-${suffix}@loyaltyos.dev`;
    const { user } = await createTestAdmin(prisma, {
      email,
      password: "pw-switch",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      await prisma.organizationMembership.create({
        data: {
          userId: user.id,
          organizationId: orgTwoId,
          role: "OPERATOR",
          programIds: [programTwoId],
          status: "ACTIVE",
        },
      });

      const login = await app.inject({
        method: "POST",
        url: "/api/v1/admin/login",
        remoteAddress: nextIp(),
        payload: { email, password: "pw-switch" },
      });
      expect(login.statusCode).toBe(200);
      // Rule 7: the default org is the membership containing the AdminUser's
      // program (org_default), not the second (older-created) membership.
      expect(login.json().data.organizationId).toBe(DEFAULT_ORG_ID);
      expect(login.json().data.programId).toBe(programAId);
      const cookie = login.cookies.find((c) => c.name === "loyaltyos_admin_session");

      const list = await app.inject({
        method: "GET",
        url: "/api/v1/admin/organizations",
        headers: { cookie: `${cookie?.name}=${cookie?.value}` },
      });
      expect(list.statusCode).toBe(200);
      expect(list.json().data).toHaveLength(2);

      const switched = await app.inject({
        method: "POST",
        url: "/api/v1/admin/organizations/active",
        headers: { cookie: `${cookie?.name}=${cookie?.value}` },
        payload: { organizationId: orgTwoId, programId: programTwoId },
      });
      expect(switched.statusCode).toBe(200);
      expect(switched.json().data).toEqual({
        organizationId: orgTwoId,
        programId: programTwoId,
      });
      const newCookie = switched.cookies.find((c) => c.name === "loyaltyos_admin_session");

      const me = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { cookie: `${newCookie?.name}=${newCookie?.value}` },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().data.programId).toBe(programTwoId);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("rejects a switch to a non-membership org (403)", async () => {
    const email = `taa-switch-denied-${suffix}@loyaltyos.dev`;
    await createTestAdmin(prisma, {
      email,
      password: "pw-switch-denied",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const cookie = await loginAs(email, "pw-switch-denied");
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/admin/organizations/active",
        headers: { cookie },
        payload: { organizationId: orgTwoId },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});

describe("whole-org membership default program", () => {
  it("switching to a whole-org membership resolves the org's oldest program", async () => {
    const orgId = `org_whole_${suffix}`;
    const oldProg = `prog_whole_old_${suffix}`;
    const newProg = `prog_whole_new_${suffix}`;
    await prisma.organization.create({ data: { id: orgId, name: `Whole ${suffix}` } });
    await prisma.program.create({
      data: {
        id: oldProg,
        name: `Whole Old ${suffix}`,
        organizationId: orgId,
        createdAt: new Date("2024-01-01T00:00:00Z"),
      },
    });
    await prisma.program.create({
      data: {
        id: newProg,
        name: `Whole New ${suffix}`,
        organizationId: orgId,
        createdAt: new Date("2025-01-01T00:00:00Z"),
      },
    });

    const email = `taa-whole-${suffix}@loyaltyos.dev`;
    const { user } = await createTestAdmin(prisma, {
      email,
      password: "pw-whole",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      await prisma.organizationMembership.create({
        data: {
          userId: user.id,
          organizationId: orgId,
          role: "OPERATOR",
          programIds: [],
          status: "ACTIVE",
        },
      });

      const cookie = await loginAs(email, "pw-whole");
      const switched = await app.inject({
        method: "POST",
        url: "/api/v1/admin/organizations/active",
        headers: { cookie },
        payload: { organizationId: orgId },
      });
      expect(switched.statusCode).toBe(200);
      expect(switched.json().data).toEqual({ organizationId: orgId, programId: oldProg });
    } finally {
      await deleteTestAdmin(prisma, email);
      await prisma.program
        .deleteMany({ where: { id: { in: [oldProg, newProg] } } })
        .catch(() => {});
      await prisma.organization.deleteMany({ where: { id: orgId } }).catch(() => {});
    }
  });
});

describe("program scope", () => {
  it("rejects a cross-program X-Program-Id (403)", async () => {
    const email = `taa-scope-${suffix}@loyaltyos.dev`;
    await createTestAdmin(prisma, {
      email,
      password: "pw-scope",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const cookie = await loginAs(email, "pw-scope");
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/campaigns",
        headers: { cookie, "x-program-id": programBId },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("FORBIDDEN");
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});

describe("/admin/me", () => {
  it("reflects the membership role and active program", async () => {
    const email = `taa-me-${suffix}@loyaltyos.dev`;
    const { admin } = await createTestAdmin(prisma, {
      email,
      password: "pw-me",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const cookie = await loginAs(email, "pw-me");
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      const data = res.json().data as {
        id: string;
        email: string;
        name: string;
        role: string;
        locale: string;
        programId: string;
      };
      expect(data.id).toBe(admin.id);
      expect(data.email).toBe(email);
      expect(data.role).toBe("OPERATOR");
      expect(data.programId).toBe(programAId);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("returns the organization scope with in-scope programs and no notice", async () => {
    const email = `taa-me-org-${suffix}@loyaltyos.dev`;
    await createTestAdmin(prisma, {
      email,
      password: "pw-me-org",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const cookie = await loginAs(email, "pw-me-org");
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      const data = res.json().data as {
        organizationId: string | null;
        organizations: { id: string; name: string; role: string; programs: { id: string }[] }[];
        notice: string | null;
      };
      expect(data.organizationId).toBe(DEFAULT_ORG_ID);
      expect(data.organizations).toHaveLength(1);
      expect(data.organizations[0].id).toBe(DEFAULT_ORG_ID);
      expect(data.organizations[0].role).toBe("OPERATOR");
      // The membership is enumerated to [programAId], so programBId is excluded.
      expect(data.organizations[0].programs.map((p) => p.id)).toEqual([programAId]);
      expect(data.notice).toBeNull();
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});

describe("unavailable active org/program falls back with a notice", () => {
  it("falls back to another ACTIVE membership and sets ORG_UNAVAILABLE", async () => {
    const email = `taa-fallback-org-${suffix}@loyaltyos.dev`;
    const { user } = await createTestAdmin(prisma, {
      email,
      password: "pw-fallback-org",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const second = await prisma.organizationMembership.create({
        data: {
          userId: user.id,
          organizationId: orgTwoId,
          role: "OPERATOR",
          programIds: [programTwoId],
          status: "ACTIVE",
        },
      });

      const cookie = await loginAs(email, "pw-fallback-org");
      const switched = await app.inject({
        method: "POST",
        url: "/api/v1/admin/organizations/active",
        headers: { cookie },
        payload: { organizationId: orgTwoId, programId: programTwoId },
      });
      expect(switched.statusCode).toBe(200);
      const newCookie = switched.cookies.find((c) => c.name === "loyaltyos_admin_session");

      // Disable the now-active membership; the session should fall back to the
      // default-org membership and report ORG_UNAVAILABLE instead of a bare 401.
      await prisma.organizationMembership.update({
        where: { id: second.id },
        data: { status: "DISABLED" },
      });

      const me = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { cookie: `${newCookie?.name}=${newCookie?.value}` },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().data.organizationId).toBe(DEFAULT_ORG_ID);
      expect(me.json().data.notice).toBe("ORG_UNAVAILABLE");
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("returns 401 when no ACTIVE membership remains", async () => {
    const email = `taa-no-membership-${suffix}@loyaltyos.dev`;
    const { membership } = await createTestAdmin(prisma, {
      email,
      password: "pw-no-membership",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const cookie = await loginAs(email, "pw-no-membership");
      await prisma.organizationMembership.update({
        where: { id: membership.id },
        data: { status: "DISABLED" },
      });

      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/campaigns",
        headers: { cookie },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("sets PROGRAM_UNAVAILABLE when the persisted program moves out of scope", async () => {
    const email = `taa-fallback-prog-${suffix}@loyaltyos.dev`;
    const { membership } = await createTestAdmin(prisma, {
      email,
      password: "pw-fallback-prog",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      // Widen to both programs, then pin the session to programBId.
      await prisma.organizationMembership.update({
        where: { id: membership.id },
        data: { programIds: [programAId, programBId] },
      });

      const cookie = await loginAs(email, "pw-fallback-prog");
      const switched = await app.inject({
        method: "POST",
        url: "/api/v1/admin/organizations/active",
        headers: { cookie },
        payload: { organizationId: DEFAULT_ORG_ID, programId: programBId },
      });
      expect(switched.statusCode).toBe(200);
      const newCookie = switched.cookies.find((c) => c.name === "loyaltyos_admin_session");

      // Narrow the membership so programBId is out of scope; the next request
      // falls back to programAId and reports PROGRAM_UNAVAILABLE.
      await prisma.organizationMembership.update({
        where: { id: membership.id },
        data: { programIds: [programAId] },
      });

      const me = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { cookie: `${newCookie?.name}=${newCookie?.value}` },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().data.programId).toBe(programAId);
      expect(me.json().data.notice).toBe("PROGRAM_UNAVAILABLE");
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});

describe("unavailable active org 409s non-/admin/me requests", () => {
  it("a POST create responds 409 TENANCY_SCOPE_CHANGED and creates nothing", async () => {
    const email = `taa-scope-409-${suffix}@loyaltyos.dev`;
    const { user } = await createTestAdmin(prisma, {
      email,
      password: "pw-scope-409",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const second = await prisma.organizationMembership.create({
        data: {
          userId: user.id,
          organizationId: orgTwoId,
          role: "OPERATOR",
          programIds: [programTwoId],
          status: "ACTIVE",
        },
      });

      const cookie = await loginAs(email, "pw-scope-409");
      const switched = await app.inject({
        method: "POST",
        url: "/api/v1/admin/organizations/active",
        headers: { cookie },
        payload: { organizationId: orgTwoId, programId: programTwoId },
      });
      expect(switched.statusCode).toBe(200);
      const newCookie = switched.cookies.find((c) => c.name === "loyaltyos_admin_session");

      // Disable the now-active org membership; the session still points at it.
      await prisma.organizationMembership.update({
        where: { id: second.id },
        data: { status: "DISABLED" },
      });

      const create = await app.inject({
        method: "POST",
        url: "/api/v1/admin/campaigns",
        headers: { cookie: `${newCookie?.name}=${newCookie?.value}` },
        payload: { name: `taa-scope-409-campaign-${suffix}`, type: "BONUS_POINTS" },
      });
      expect(create.statusCode).toBe(409);
      expect(create.json().error.code).toBe("TENANCY_SCOPE_CHANGED");

      // Nothing was written in any org: the write must not silently execute in
      // the fallback org.
      const created = await prisma.campaign.count({
        where: { name: `taa-scope-409-campaign-${suffix}` },
      });
      expect(created).toBe(0);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("GET /admin/me falls back, updates the session in place, and the same cookie works", async () => {
    const email = `taa-me-persist-${suffix}@loyaltyos.dev`;
    const { user } = await createTestAdmin(prisma, {
      email,
      password: "pw-me-persist",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const second = await prisma.organizationMembership.create({
        data: {
          userId: user.id,
          organizationId: orgTwoId,
          role: "OPERATOR",
          programIds: [programTwoId],
          status: "ACTIVE",
        },
      });

      const cookie = await loginAs(email, "pw-me-persist");
      const switched = await app.inject({
        method: "POST",
        url: "/api/v1/admin/organizations/active",
        headers: { cookie },
        payload: { organizationId: orgTwoId, programId: programTwoId },
      });
      expect(switched.statusCode).toBe(200);
      const newCookie = switched.cookies.find((c) => c.name === "loyaltyos_admin_session");
      const cookieHeader = `${newCookie?.name}=${newCookie?.value}`;

      await prisma.organizationMembership.update({
        where: { id: second.id },
        data: { status: "DISABLED" },
      });

      const me = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { cookie: cookieHeader },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().data.organizationId).toBe(DEFAULT_ORG_ID);
      expect(me.json().data.notice).toBe("ORG_UNAVAILABLE");
      // The fallback must NOT rotate the session: no new Set-Cookie, so another
      // open tab keeps its (still-valid) cookie.
      const rotatedCookie = me.cookies.find((c) => c.name === "loyaltyos_admin_session");
      expect(rotatedCookie).toBeUndefined();

      // The same cookie now resolves the fallback org cleanly: no notice, and a
      // normal request works.
      const meAgain = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { cookie: cookieHeader },
      });
      expect(meAgain.statusCode).toBe(200);
      expect(meAgain.json().data.organizationId).toBe(DEFAULT_ORG_ID);
      expect(meAgain.json().data.notice).toBeNull();

      const campaigns = await app.inject({
        method: "GET",
        url: "/api/v1/admin/campaigns",
        headers: { cookie: cookieHeader },
      });
      expect(campaigns.statusCode).toBe(200);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("two concurrent GET /admin/me with the same cookie both 200 without a new cookie", async () => {
    const email = `taa-me-concurrent-${suffix}@loyaltyos.dev`;
    const { user } = await createTestAdmin(prisma, {
      email,
      password: "pw-me-concurrent",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const second = await prisma.organizationMembership.create({
        data: {
          userId: user.id,
          organizationId: orgTwoId,
          role: "OPERATOR",
          programIds: [programTwoId],
          status: "ACTIVE",
        },
      });

      const cookie = await loginAs(email, "pw-me-concurrent");
      const switched = await app.inject({
        method: "POST",
        url: "/api/v1/admin/organizations/active",
        headers: { cookie },
        payload: { organizationId: orgTwoId, programId: programTwoId },
      });
      expect(switched.statusCode).toBe(200);
      const newCookie = switched.cookies.find((c) => c.name === "loyaltyos_admin_session");
      const cookieHeader = `${newCookie?.name}=${newCookie?.value}`;

      await prisma.organizationMembership.update({
        where: { id: second.id },
        data: { status: "DISABLED" },
      });

      // The fallback is deterministic, so two simultaneous /admin/me requests
      // update the same session row to the same values: both succeed, neither
      // issues a fresh cookie, and the session ends up on the fallback org.
      const [me1, me2] = await Promise.all([
        app.inject({ method: "GET", url: "/api/v1/admin/me", headers: { cookie: cookieHeader } }),
        app.inject({ method: "GET", url: "/api/v1/admin/me", headers: { cookie: cookieHeader } }),
      ]);
      expect(me1.statusCode).toBe(200);
      expect(me2.statusCode).toBe(200);
      expect(me1.json().data.organizationId).toBe(DEFAULT_ORG_ID);
      expect(me2.json().data.organizationId).toBe(DEFAULT_ORG_ID);
      expect(me1.json().data.notice).toBe("ORG_UNAVAILABLE");
      expect(me2.json().data.notice).toBe("ORG_UNAVAILABLE");
      expect(me1.cookies.find((c) => c.name === "loyaltyos_admin_session")).toBeUndefined();
      expect(me2.cookies.find((c) => c.name === "loyaltyos_admin_session")).toBeUndefined();

      // The session row persists the fallback org without being rotated.
      const sessionId = newCookie?.value;
      const session = await prisma.adminSession.findUnique({ where: { id: sessionId } });
      expect(session?.activeOrganizationId).toBe(DEFAULT_ORG_ID);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});

describe("a PAT cannot switch org/program", () => {
  it("POST /admin/organizations/active is 403 for a PAT", async () => {
    const email = `taa-pat-switch-${suffix}@loyaltyos.dev`;
    const { admin, membership } = await createTestAdmin(prisma, {
      email,
      password: "pw-pat-switch",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const token = await mintPat(prisma, {
        membershipId: membership.id,
        adminUserId: admin.id,
        role: "OPERATOR",
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/admin/organizations/active",
        headers: { authorization: `Bearer ${token}` },
        payload: { organizationId: DEFAULT_ORG_ID },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("FORBIDDEN");
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("GET /admin/me returns only the PAT's org (no org list) and never falls back", async () => {
    const email = `taa-pat-me-${suffix}@loyaltyos.dev`;
    const { admin, membership } = await createTestAdmin(prisma, {
      email,
      password: "pw-pat-me",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const token = await mintPat(prisma, {
        membershipId: membership.id,
        adminUserId: admin.id,
        role: "OPERATOR",
      });
      const me = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().data.organizationId).toBe(DEFAULT_ORG_ID);
      // A PAT must not enumerate the admin's other memberships across the tenant
      // boundary, and it does not fall back when its own membership is disabled.
      expect(me.json().data.organizations).toEqual([]);
      expect(me.json().data.notice).toBeNull();
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});

describe("legacy mode (TENANCY_ADMIN_AUTH=legacy)", () => {
  it("logs in against the AdminUser and serves org endpoints 404", async () => {
    vi.stubEnv("TENANCY_ADMIN_AUTH", "legacy");
    const email = `taa-legacy-${suffix}@loyaltyos.dev`;
    await createTestAdmin(prisma, {
      email,
      password: "pw-legacy",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const cookie = await loginAs(email, "pw-legacy");

      const list = await app.inject({
        method: "GET",
        url: "/api/v1/admin/organizations",
        headers: { cookie },
      });
      expect(list.statusCode).toBe(404);

      const switchRes = await app.inject({
        method: "POST",
        url: "/api/v1/admin/organizations/active",
        headers: { cookie },
        payload: { organizationId: DEFAULT_ORG_ID },
      });
      expect(switchRes.statusCode).toBe(404);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("returns a null organization scope from /admin/me", async () => {
    vi.stubEnv("TENANCY_ADMIN_AUTH", "legacy");
    const email = `taa-legacy-me-${suffix}@loyaltyos.dev`;
    await createTestAdmin(prisma, {
      email,
      password: "pw-legacy-me",
      role: "OPERATOR",
      programId: programAId,
    });

    try {
      const cookie = await loginAs(email, "pw-legacy-me");
      const me = await app.inject({
        method: "GET",
        url: "/api/v1/admin/me",
        headers: { cookie },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().data.organizationId).toBeNull();
      expect(me.json().data.organizations).toEqual([]);
      expect(me.json().data.notice).toBeNull();
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});
