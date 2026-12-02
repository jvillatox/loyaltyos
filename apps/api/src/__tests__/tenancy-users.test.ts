import { hashPassword } from "@loyaltyos/core";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../app.js";
import {
  assertUniqueAdminEmails,
  backfillTenancyUsers,
  DEFAULT_ORG_ID,
  listMembershipPrograms,
  resolveDefaultProgramId,
  syncAdminUserToTenancy,
} from "../lib/tenancy-users.js";
import { createTestAdmin, deleteTestAdmin } from "./helpers/test-admin.js";

// Tenancy mirror (PR 2, docs/design/tenancy.md §4). These tests prove the
// compatibility path: every AdminUser write is mirrored into User +
// OrganizationMembership in the same transaction, the backfill is idempotent,
// duplicate emails are rejected loudly, and admin login / PATCH /admin/me keep
// working while staying in sync. Existing admin-auth.test.ts and pat.e2e.test.ts
// already cover login + personal access token regression unchanged.

let app: FastifyInstance;
let prisma: PrismaClient;

const suffix = Date.now().toString();

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
  prisma = (await import("../db.js")).prisma;
});

afterAll(async () => {
  await app.close();
});

describe("syncAdminUserToTenancy", () => {
  it("mirrors an AdminUser into a User and OrganizationMembership", async () => {
    const email = `sync-${suffix}@loyaltyos.dev`;
    const admin = await prisma.adminUser.create({
      data: {
        email,
        name: "Sync Test",
        passwordHash: await hashPassword("pw-sync"),
        role: "OPERATOR",
        programId: "prog_dev",
      },
    });

    try {
      await syncAdminUserToTenancy(prisma, admin);

      const user = await prisma.user.findUnique({ where: { email } });
      expect(user).not.toBeNull();
      expect(user?.name).toBe("Sync Test");
      expect(user?.status).toBe("ACTIVE");
      expect(user?.passwordHash).toBe(admin.passwordHash);

      const membership = await prisma.organizationMembership.findUnique({
        where: { userId_organizationId: { userId: user!.id, organizationId: DEFAULT_ORG_ID } },
      });
      expect(membership).not.toBeNull();
      expect(membership?.role).toBe("OPERATOR");
      expect(membership?.programIds).toEqual(["prog_dev"]);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("reflects an isActive=false AdminUser as a DISABLED user/membership", async () => {
    const email = `inactive-${suffix}@loyaltyos.dev`;
    const admin = await prisma.adminUser.create({
      data: {
        email,
        name: "Inactive Test",
        passwordHash: await hashPassword("pw-inactive"),
        role: "ANALYST",
        programId: "prog_dev",
        isActive: false,
      },
    });

    try {
      await syncAdminUserToTenancy(prisma, admin);

      const user = await prisma.user.findUnique({ where: { email } });
      expect(user?.status).toBe("DISABLED");
      const membership = await prisma.organizationMembership.findUnique({
        where: { userId_organizationId: { userId: user!.id, organizationId: DEFAULT_ORG_ID } },
      });
      expect(membership?.status).toBe("DISABLED");
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("updates the membership role when the AdminUser role changes", async () => {
    const email = `role-${suffix}@loyaltyos.dev`;
    const admin = await prisma.adminUser.create({
      data: {
        email,
        name: "Role Test",
        passwordHash: await hashPassword("pw-role"),
        role: "OPERATOR",
        programId: "prog_dev",
      },
    });

    try {
      await syncAdminUserToTenancy(prisma, admin);
      const updated = await prisma.adminUser.update({
        where: { id: admin.id },
        data: { role: "ANALYST" },
      });
      await syncAdminUserToTenancy(prisma, updated);

      const user = await prisma.user.findUnique({ where: { email } });
      const membership = await prisma.organizationMembership.findUnique({
        where: { userId_organizationId: { userId: user!.id, organizationId: DEFAULT_ORG_ID } },
      });
      expect(membership?.role).toBe("ANALYST");
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});

describe("backfillTenancyUsers", () => {
  it("is idempotent: two runs produce the same records", async () => {
    const email = `backfill-${suffix}@loyaltyos.dev`;
    await prisma.adminUser.create({
      data: {
        email,
        name: "Backfill Test",
        passwordHash: await hashPassword("pw-backfill"),
        role: "OPERATOR",
        programId: "prog_dev",
      },
    });

    try {
      // Run the backfill twice. Idempotency is asserted on this user's mirror
      // (below), not on global User/membership counts — those change as other
      // test files create Users in parallel workers.
      await backfillTenancyUsers(prisma);
      await backfillTenancyUsers(prisma);

      const user = await prisma.user.findUnique({ where: { email } });
      expect(user).not.toBeNull();
      const memberships = await prisma.organizationMembership.findMany({
        where: { userId: user!.id, organizationId: DEFAULT_ORG_ID },
      });
      expect(memberships).toHaveLength(1);
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});

describe("resolveDefaultProgramId (whole-org membership)", () => {
  it("falls back to the org's oldest program when programIds is empty", async () => {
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

    try {
      const resolved = await resolveDefaultProgramId(
        prisma,
        { organizationId: orgId, programIds: [] },
        null,
      );
      expect(resolved).toBe(oldProg);
    } finally {
      await prisma.program
        .deleteMany({ where: { id: { in: [oldProg, newProg] } } })
        .catch(() => {});
      await prisma.organization.deleteMany({ where: { id: orgId } }).catch(() => {});
    }
  });

  it("still honours a preferred program in scope for a whole-org membership", async () => {
    const orgId = `org_whole_pref_${suffix}`;
    const prog = `prog_whole_pref_${suffix}`;
    await prisma.organization.create({ data: { id: orgId, name: `Whole Pref ${suffix}` } });
    await prisma.program.create({
      data: { id: prog, name: `Whole Pref ${suffix}`, organizationId: orgId },
    });

    try {
      const resolved = await resolveDefaultProgramId(
        prisma,
        { organizationId: orgId, programIds: [] },
        prog,
      );
      expect(resolved).toBe(prog);
    } finally {
      await prisma.program.deleteMany({ where: { id: prog } }).catch(() => {});
      await prisma.organization.deleteMany({ where: { id: orgId } }).catch(() => {});
    }
  });
});

describe("listMembershipPrograms", () => {
  it("returns every program for a whole-org membership, oldest first", async () => {
    const orgId = `org_lmp_${suffix}`;
    const oldProg = `prog_lmp_old_${suffix}`;
    const newProg = `prog_lmp_new_${suffix}`;
    await prisma.organization.create({ data: { id: orgId, name: `LMP ${suffix}` } });
    await prisma.program.create({
      data: {
        id: oldProg,
        name: `LMP Old ${suffix}`,
        organizationId: orgId,
        createdAt: new Date("2024-01-01T00:00:00Z"),
      },
    });
    await prisma.program.create({
      data: {
        id: newProg,
        name: `LMP New ${suffix}`,
        organizationId: orgId,
        createdAt: new Date("2025-01-01T00:00:00Z"),
      },
    });

    try {
      const programs = await listMembershipPrograms(prisma, {
        organizationId: orgId,
        programIds: [],
      });
      expect(programs.map((p) => p.id)).toEqual([oldProg, newProg]);
    } finally {
      await prisma.program
        .deleteMany({ where: { id: { in: [oldProg, newProg] } } })
        .catch(() => {});
      await prisma.organization.deleteMany({ where: { id: orgId } }).catch(() => {});
    }
  });

  it("returns only in-scope programs for an enumerated membership", async () => {
    const orgId = `org_lmp_enum_${suffix}`;
    const inScope = `prog_lmp_in_${suffix}`;
    const outOfScope = `prog_lmp_out_${suffix}`;
    await prisma.organization.create({ data: { id: orgId, name: `LMP Enum ${suffix}` } });
    await prisma.program.create({
      data: {
        id: inScope,
        name: `LMP In ${suffix}`,
        organizationId: orgId,
        createdAt: new Date("2024-01-01T00:00:00Z"),
      },
    });
    await prisma.program.create({
      data: {
        id: outOfScope,
        name: `LMP Out ${suffix}`,
        organizationId: orgId,
        createdAt: new Date("2025-01-01T00:00:00Z"),
      },
    });

    try {
      const programs = await listMembershipPrograms(prisma, {
        organizationId: orgId,
        programIds: [inScope],
      });
      expect(programs.map((p) => p.id)).toEqual([inScope]);
    } finally {
      await prisma.program
        .deleteMany({ where: { id: { in: [inScope, outOfScope] } } })
        .catch(() => {});
      await prisma.organization.deleteMany({ where: { id: orgId } }).catch(() => {});
    }
  });
});

describe("duplicate AdminUser email handling", () => {
  it("rejects a second AdminUser with the same email (P2002)", async () => {
    const email = `dup-${suffix}@loyaltyos.dev`;
    const admin = await prisma.adminUser.create({
      data: {
        email,
        name: "Duplicate Test",
        passwordHash: await hashPassword("pw-dup"),
        role: "OPERATOR",
        programId: "prog_dev",
      },
    });

    try {
      await expect(
        prisma.adminUser.create({
          data: {
            email,
            name: "Duplicate Test 2",
            passwordHash: await hashPassword("pw-dup-2"),
            role: "ANALYST",
            programId: "prog_dev",
          },
        }),
      ).rejects.toMatchObject({ code: "P2002" });
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("assertUniqueAdminEmails fails with a clear message on duplicates", () => {
    expect(() =>
      assertUniqueAdminEmails(["a@loyaltyos.dev", "b@loyaltyos.dev", "a@loyaltyos.dev"]),
    ).toThrowError(/duplicate AdminUser email "a@loyaltyos.dev"/);
  });

  it("assertUniqueAdminEmails passes on unique emails", () => {
    expect(() => assertUniqueAdminEmails(["a@loyaltyos.dev", "b@loyaltyos.dev"])).not.toThrow();
  });
});

describe("admin auth keeps the AdminUser mirror in sync (reverse direction)", () => {
  it("POST /admin/login sets User.lastLoginAt and mirrors it to AdminUser", async () => {
    const email = `login-sync-${suffix}@loyaltyos.dev`;
    const password = "pw-login-sync";
    await createTestAdmin(prisma, {
      email,
      name: "Login Sync",
      password,
      role: "OPERATOR",
      programId: "prog_dev",
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/admin/login",
        payload: { email, password },
      });
      expect(res.statusCode).toBe(200);

      const user = await prisma.user.findUnique({ where: { email } });
      expect(user?.lastLoginAt).not.toBeNull();
      const mirror = await prisma.adminUser.findUnique({ where: { email } });
      expect(mirror?.lastLoginAt).not.toBeNull();
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });

  it("PATCH /admin/me updates User.name and mirrors it to AdminUser", async () => {
    const email = `patch-sync-${suffix}@loyaltyos.dev`;
    const password = "pw-patch-sync";
    await createTestAdmin(prisma, {
      email,
      name: "Before",
      password,
      role: "OPERATOR",
      programId: "prog_dev",
    });

    try {
      const login = await app.inject({
        method: "POST",
        url: "/api/v1/admin/login",
        payload: { email, password },
      });
      expect(login.statusCode).toBe(200);
      const cookie = login.cookies.find((c) => c.name === "loyaltyos_admin_session");

      const res = await app.inject({
        method: "PATCH",
        url: "/api/v1/admin/me",
        headers: { cookie: `${cookie?.name}=${cookie?.value}` },
        payload: { name: "After" },
      });
      expect(res.statusCode).toBe(200);

      const user = await prisma.user.findUnique({ where: { email } });
      expect(user?.name).toBe("After");
      const mirror = await prisma.adminUser.findUnique({ where: { email } });
      expect(mirror?.name).toBe("After");
    } finally {
      await deleteTestAdmin(prisma, email);
    }
  });
});
