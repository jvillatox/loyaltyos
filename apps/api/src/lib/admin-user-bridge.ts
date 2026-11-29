import type { AdminUser } from "@prisma/client";

import type { TenantDb } from "./tenancy-users.js";

// Bridge between the legacy AdminUser row and the tenancy identity `User`.
// `User.email` and `AdminUser.email` are both unique and kept in sync by the
// mirrors, so the mapping is deterministic 1:1 (docs/design/tenancy.md §7).
// PATs are bound to a membership (PR 8) but `adminUserId` is retained as a
// nullable SetNull bridge for the TENANCY_ADMIN_AUTH=legacy rollback, so these
// helpers still resolve the AdminUser side of that bridge.

export async function resolveAdminUserByEmail(
  db: TenantDb,
  email: string,
): Promise<AdminUser | null> {
  return db.adminUser.findUnique({ where: { email } });
}

// Resolves the identity-root User.id for a legacy AdminUser.id (AdminUser → User
// by email). Returns null when the AdminUser has not been mirrored into a User.
export async function resolveUserIdForAdminUser(
  db: TenantDb,
  adminUserId: string,
): Promise<string | null> {
  const adminUser = await db.adminUser.findUnique({
    where: { id: adminUserId },
    select: { email: true },
  });
  if (!adminUser) {
    return null;
  }
  const user = await db.user.findUnique({
    where: { email: adminUser.email },
    select: { id: true },
  });
  return user?.id ?? null;
}
