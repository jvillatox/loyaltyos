import type { PrismaClient } from "@loyaltyos/db";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertMasterKeyConfigured,
  assertNoDefaultApiKey,
  assertTenancyAdminAuthReady,
} from "../lib/boot-guards.js";

function mockDb(result: unknown): Pick<PrismaClient, "apiKey"> {
  return {
    apiKey: {
      findFirst: vi.fn().mockResolvedValue(result),
    },
  } as unknown as Pick<PrismaClient, "apiKey">;
}

type AdminAuthDb = Pick<
  PrismaClient,
  "adminUser" | "user" | "organizationMembership" | "$queryRawUnsafe"
>;

function mockAdminAuthDb(
  overrides: Partial<{
    admins: { email: string }[];
    user: { id: string } | null;
    membership: { id: string } | null;
    orphanPrograms: number;
  }> = {},
): AdminAuthDb {
  return {
    adminUser: { findMany: vi.fn().mockResolvedValue(overrides.admins ?? []) },
    user: { findUnique: vi.fn().mockResolvedValue(overrides.user ?? null) },
    organizationMembership: {
      findFirst: vi.fn().mockResolvedValue(overrides.membership ?? null),
    },
    $queryRawUnsafe: vi.fn().mockResolvedValue([{ n: overrides.orphanPrograms ?? 0 }]),
  } as unknown as AdminAuthDb;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("assertNoDefaultApiKey", () => {
  it("throws in production when an active dev-key exists", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const db = mockDb({ id: "key-1", keyHash: "dev-key", isActive: true });

    await expect(assertNoDefaultApiKey(db)).rejects.toThrow(/dev-key/);
  });

  it("does not throw in production when no active dev-key exists", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const db = mockDb(null);

    await expect(assertNoDefaultApiKey(db)).resolves.toBeUndefined();
  });

  it("does not throw outside production even with a dev-key", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const db = mockDb({ id: "key-1", keyHash: "dev-key", isActive: true });

    await expect(assertNoDefaultApiKey(db)).resolves.toBeUndefined();
    expect(db.apiKey.findFirst).not.toHaveBeenCalled();
  });
});

describe("assertMasterKeyConfigured", () => {
  it("throws in production when KMS_MASTER_KEY is missing", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("KMS_MASTER_KEY", undefined);

    expect(() => assertMasterKeyConfigured()).toThrow(/KMS_MASTER_KEY/);
  });

  it("throws in production when KMS_MASTER_KEY is shorter than 32 characters", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("KMS_MASTER_KEY", "too-short");

    expect(() => assertMasterKeyConfigured()).toThrow(/KMS_MASTER_KEY/);
  });

  it("does not throw in production with a 32+ character key", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("KMS_MASTER_KEY", "x".repeat(32));

    expect(() => assertMasterKeyConfigured()).not.toThrow();
  });

  it("does not throw outside production when KMS_MASTER_KEY is missing", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("KMS_MASTER_KEY", undefined);

    expect(() => assertMasterKeyConfigured()).not.toThrow();
  });
});

describe("assertTenancyAdminAuthReady", () => {
  it("throws in user mode when an active AdminUser has no mirrored User", async () => {
    vi.stubEnv("TENANCY_ADMIN_AUTH", "user");
    const db = mockAdminAuthDb({
      admins: [{ email: "orphan@loyaltyos.dev" }],
      user: null,
      membership: null,
    });

    await expect(assertTenancyAdminAuthReady(db)).rejects.toThrow(/no mirrored User/);
  });

  it("throws in user mode when a User has no ACTIVE membership", async () => {
    vi.stubEnv("TENANCY_ADMIN_AUTH", "user");
    const db = mockAdminAuthDb({
      admins: [{ email: "admin@loyaltyos.dev" }],
      user: { id: "user-1" },
      membership: null,
    });

    await expect(assertTenancyAdminAuthReady(db)).rejects.toThrow(/no ACTIVE membership/);
  });

  it("throws in user mode when a Program has no organizationId", async () => {
    vi.stubEnv("TENANCY_ADMIN_AUTH", "user");
    const db = mockAdminAuthDb({
      admins: [],
      orphanPrograms: 3,
    });

    await expect(assertTenancyAdminAuthReady(db)).rejects.toThrow(
      /Program\(s\) have no organizationId/,
    );
  });

  it("does not throw when all active admins are mirrored and programs are bound", async () => {
    vi.stubEnv("TENANCY_ADMIN_AUTH", "user");
    const db = mockAdminAuthDb({
      admins: [{ email: "admin@loyaltyos.dev" }],
      user: { id: "user-1" },
      membership: { id: "mem-1" },
      orphanPrograms: 0,
    });

    await expect(assertTenancyAdminAuthReady(db)).resolves.toBeUndefined();
  });

  it("skips in legacy mode (no queries)", async () => {
    vi.stubEnv("TENANCY_ADMIN_AUTH", "legacy");
    const db = mockAdminAuthDb({ admins: [{ email: "admin@loyaltyos.dev" }], user: null });

    await expect(assertTenancyAdminAuthReady(db)).resolves.toBeUndefined();
    expect(db.adminUser.findMany).not.toHaveBeenCalled();
  });
});
