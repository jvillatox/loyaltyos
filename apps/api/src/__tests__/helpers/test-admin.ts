import { randomBytes } from "node:crypto";

import { hashPassword } from "@loyaltyos/core";
import type {
  AdminRole,
  AdminUser,
  OrganizationMembership,
  PrismaClient,
  User,
} from "@prisma/client";

import { createAdminUser } from "../../admin-create.js";
import { apiKeyPrefix, generateToken, hashToken } from "../../lib/personal-access-token.js";
import { DEFAULT_ORG_ID } from "../../lib/tenancy-users.js";

// Shared test fixture for PR 7: admin identity now lives on the tenancy `User` +
// `OrganizationMembership` (with `AdminUser` as the reverse mirror). Tests that
// need to log in as an admin must produce the full identity, not just an
// `AdminUser` row — `POST /admin/login` in `user` mode reads `User.passwordHash`
// and the active membership.

export interface TestAdmin {
  admin: AdminUser;
  user: User;
  membership: OrganizationMembership;
  password: string;
}

export async function createTestAdmin(
  prisma: PrismaClient,
  input: {
    email: string;
    password: string;
    role: AdminRole;
    programId: string;
    name?: string;
  },
): Promise<TestAdmin> {
  const passwordHash = await hashPassword(input.password);
  const admin = await createAdminUser(prisma, {
    email: input.email,
    name: input.name ?? input.email,
    role: input.role,
    programId: input.programId,
    passwordHash,
  });
  const user = await prisma.user.findUniqueOrThrow({ where: { email: input.email } });
  const membership = await prisma.organizationMembership.findUniqueOrThrow({
    where: { userId_organizationId: { userId: user.id, organizationId: DEFAULT_ORG_ID } },
  });
  return { admin, user, membership, password: input.password };
}

// Mints a personal access token bound to a membership (PR 8). `adminUserId` is
// the retained nullable bridge for the TENANCY_ADMIN_AUTH=legacy rollback; pass
// it when the token must also authenticate in legacy mode.
export async function mintPat(
  prisma: PrismaClient,
  input: {
    membershipId: string;
    adminUserId?: string | null;
    role: AdminRole;
    name?: string;
  },
): Promise<string> {
  const { token, tokenHash, prefix } = generateToken();
  await prisma.personalAccessToken.create({
    data: {
      membershipId: input.membershipId,
      adminUserId: input.adminUserId ?? null,
      name: input.name ?? `pat-${Date.now().toString()}`,
      tokenHash,
      prefix,
      role: input.role,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  });
  return token;
}

// Mints an API key (PR 9). Only the SHA-256 hash + a short non-identifying
// prefix are persisted; returns the plaintext key for the `X-API-Key` header.
// `prefix` mirrors the migration's `left(key, LEAST(8, length(key) / 4))`.
export async function mintApiKey(
  prisma: PrismaClient,
  input: { programId: string; scope: string; key?: string; name?: string },
): Promise<string> {
  const key = input.key ?? randomBytes(24).toString("hex");
  await prisma.apiKey.create({
    data: {
      programId: input.programId,
      keyHash: hashToken(key),
      prefix: apiKeyPrefix(key),
      scope: input.scope,
      name: input.name ?? `api-key-${Date.now().toString()}`,
    },
  });
  return key;
}

// Deletes the whole identity (User cascades membership + admin sessions; the
// AdminUser mirror is a separate row keyed by the same email).
export async function deleteTestAdmin(prisma: PrismaClient, email: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { email } });
  if (user) {
    await prisma.organizationMembership.deleteMany({ where: { userId: user.id } }).catch(() => {});
    await prisma.adminSession.deleteMany({ where: { userId: user.id } }).catch(() => {});
    await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
  }
  await prisma.adminUser.deleteMany({ where: { email } }).catch(() => {});
}
