-- PR 7: AdminSession.userId switches from AdminUser to the tenancy identity root
-- User (docs/design/tenancy.md §7 row 7). Existing sessions are remapped to the
-- User that mirrors their AdminUser by email; sessions whose AdminUser never
-- migrated into the identity tables are deleted (they cannot be revalidated).

-- ── Automatic backfill ──────────────────────────────────────────────────────
-- A v1.9.3 install has no `User`/`OrganizationMembership` rows and no
-- `Program.organizationId`; those are only created by the manual
-- `tenancy:backfill-users` script. Without this step the session remap below
-- would join against an empty `User` table and delete every session, locking
-- the admin out. So we backfill first, idempotently, producing exactly the rows
-- that `syncAdminUserToTenancy` would (re-running `tenancy:backfill-users`
-- afterwards is a no-op). `updatedAt` has no DB default, so it is set here.

-- Default org (DEFAULT_ORG_ID / DEFAULT_ORG_NAME from tenancy-users.ts).
INSERT INTO "Organization" ("id", "name", "updatedAt")
VALUES ('org_default', 'Default', now())
ON CONFLICT ("id") DO NOTHING;

-- One User per AdminUser, keyed on the unique email. isActive maps to
-- UserStatus (ACTIVE/DISABLED), mirroring syncAdminUserToTenancy.
INSERT INTO "User" ("id", "email", "passwordHash", "name", "status", "locale", "lastLoginAt", "updatedAt")
SELECT
  'usr_' || a."id",
  a."email",
  a."passwordHash",
  a."name",
  CASE WHEN a."isActive" THEN 'ACTIVE'::"UserStatus" ELSE 'DISABLED'::"UserStatus" END,
  a."locale",
  a."lastLoginAt",
  now()
FROM "AdminUser" AS a
ON CONFLICT ("email") DO NOTHING;

-- One OrganizationMembership per AdminUser in the default org, scoped to the
-- admin's single program. status mirrors isActive, same as the User above.
INSERT INTO "OrganizationMembership" ("id", "userId", "organizationId", "role", "programIds", "status", "updatedAt")
SELECT
  'mem_' || a."id",
  u."id",
  'org_default',
  a."role",
  ARRAY[a."programId"]::TEXT[],
  CASE WHEN a."isActive" THEN 'ACTIVE'::"MembershipStatus" ELSE 'DISABLED'::"MembershipStatus" END,
  now()
FROM "AdminUser" AS a
JOIN "User" AS u ON u."email" = a."email"
ON CONFLICT ("userId", "organizationId") DO NOTHING;

-- Bind every program to the default org. Child-table rows keep NULL
-- organizationId here; that is inert while the composite FKs are MATCH SIMPLE
-- and TENANCY_RLS is off/audit, and the full backfill (tenancy:backfill) is only
-- a prerequisite for TENANCY_RLS=enforce.
UPDATE "Program" SET "organizationId" = 'org_default' WHERE "organizationId" IS NULL;

-- ── Session remap ───────────────────────────────────────────────────────────

-- Drop the old FK so userId can be remapped onto User rows.
ALTER TABLE "AdminSession" DROP CONSTRAINT "AdminSession_userId_fkey";

-- The active org/program scope selection is persisted on the session; null means
-- "resolve from the default membership" (pre-migration sessions).
ALTER TABLE "AdminSession" ADD COLUMN "activeOrganizationId" TEXT;
ALTER TABLE "AdminSession" ADD COLUMN "activeProgramId" TEXT;

-- Remap each session to the User.id whose email matches its AdminUser.email
-- (both emails are unique, so this is a deterministic 1:1 mapping).
UPDATE "AdminSession" AS s
SET "userId" = u."id"
FROM "AdminUser" AS a
JOIN "User" AS u ON u."email" = a."email"
WHERE s."userId" = a."id";

-- Delete any session still pointing at a live AdminUser.id (no matching User).
DELETE FROM "AdminSession" AS s
USING "AdminUser" AS a
WHERE s."userId" = a."id";

-- Recreate the FK against User.
ALTER TABLE "AdminSession" ADD CONSTRAINT "AdminSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
