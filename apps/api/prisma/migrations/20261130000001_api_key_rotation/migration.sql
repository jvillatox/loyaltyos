-- Issue #97: API key rotation. Add an optional "previous key" with a grace
-- window so a rotated key keeps working until previousKeyExpiresAt. Purely
-- additive — no data migration, no rollback surface.

ALTER TABLE "ApiKey" ADD COLUMN "previousKeyHash" TEXT;
ALTER TABLE "ApiKey" ADD COLUMN "previousKeyExpiresAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "ApiKey_previousKeyHash_key" ON "ApiKey"("previousKeyHash");
