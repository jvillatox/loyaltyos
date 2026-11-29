-- PR 8: PersonalAccessToken binds to OrganizationMembership (docs/design/tenancy.md
-- §7 row 8) instead of AdminUser. The effective role and program/org scope now come
-- from the membership row, read fresh on every request. `adminUserId` is retained
-- (nullable, SetNull) for the TENANCY_ADMIN_AUTH=legacy rollback and is scheduled
-- for removal in a later "contract" PR.

-- ── Add membershipId and backfill ───────────────────────────────────────────

ALTER TABLE "PersonalAccessToken" ADD COLUMN "membershipId" TEXT;

-- (a) Primary mapping: the owner's membership in the org of their AdminUser's
--     program (Program.organizationId of AdminUser.programId). Both emails are
--     unique and OrganizationMembership is unique on (userId, organizationId),
--     so this join is a deterministic 1:1.
UPDATE "PersonalAccessToken" AS p
SET "membershipId" = m."id"
FROM "AdminUser" AS a
JOIN "User" AS u ON u."email" = a."email"
JOIN "Program" AS pr ON pr."id" = a."programId"
JOIN "OrganizationMembership" AS m
  ON m."userId" = u."id" AND m."organizationId" = pr."organizationId"
WHERE a."id" = p."adminUserId";

-- (b) Fallback: the owner's oldest membership by createdAt. No status filter on
--     purpose — a PAT owned by a disabled admin is still mapped (and then
--     rejected with 401 on the next request), never silently dropped here.
UPDATE "PersonalAccessToken" AS p
SET "membershipId" = (
  SELECT m2."id"
  FROM "AdminUser" AS a2
  JOIN "User" AS u2 ON u2."email" = a2."email"
  JOIN "OrganizationMembership" AS m2 ON m2."userId" = u2."id"
  WHERE a2."id" = p."adminUserId"
  ORDER BY m2."createdAt" ASC, m2."id" ASC
  LIMIT 1
)
WHERE p."membershipId" IS NULL;

-- (c) Orphan PATs (their owner has no membership at all) can no longer
--     authenticate under the membership model — drop them rather than abort the
--     migration.
DELETE FROM "PersonalAccessToken" WHERE "membershipId" IS NULL;

-- ── membershipId becomes the required FK (Cascade) ───────────────────────────

ALTER TABLE "PersonalAccessToken" ALTER COLUMN "membershipId" SET NOT NULL;
ALTER TABLE "PersonalAccessToken" ADD CONSTRAINT "PersonalAccessToken_membershipId_fkey"
  FOREIGN KEY ("membershipId") REFERENCES "OrganizationMembership"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "PersonalAccessToken_membershipId_idx" ON "PersonalAccessToken"("membershipId");

-- ── adminUserId survives as a nullable SetNull bridge (expand/contract) ──────

ALTER TABLE "PersonalAccessToken" DROP CONSTRAINT "PersonalAccessToken_adminUserId_fkey";
ALTER TABLE "PersonalAccessToken" ADD CONSTRAINT "PersonalAccessToken_adminUserId_fkey"
  FOREIGN KEY ("adminUserId") REFERENCES "AdminUser"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PersonalAccessToken" ALTER COLUMN "adminUserId" DROP NOT NULL;

-- ── AuditLog.patId (plain text, no FK) ──────────────────────────────────────
-- Kept FK-free so audit history survives the cascaded delete of a token when its
-- membership is removed. User.id remains in actorId; metadata.patId is kept too.

ALTER TABLE "AuditLog" ADD COLUMN "patId" TEXT;
CREATE INDEX "AuditLog_patId_idx" ON "AuditLog"("patId");
