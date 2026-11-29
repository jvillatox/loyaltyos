-- PR 9: hash API keys (docs/design/tenancy.md §7 row 9). Store only SHA-256
-- (hex) of the key plus a short visible prefix; look up by hash. The plaintext
-- `key` column is dropped in this same migration — rolling back to an earlier
-- release requires restoring it from a backup.

ALTER TABLE "ApiKey" ADD COLUMN "keyHash" TEXT;
ALTER TABLE "ApiKey" ADD COLUMN "prefix" TEXT;

-- sha256() + convert_to() + encode() are all built-in (no extension needed):
-- encode(sha256(convert_to(key, 'UTF8')), 'hex') equals Node's
-- crypto.createHash('sha256').update(key).digest('hex'). The prefix never
-- reveals more than a quarter of the key, capped at 8 characters.
UPDATE "ApiKey"
SET "keyHash" = encode(sha256(convert_to("key", 'UTF8')), 'hex'),
    "prefix" = left("key", LEAST(8, length("key") / 4));

ALTER TABLE "ApiKey" ALTER COLUMN "keyHash" SET NOT NULL;
ALTER TABLE "ApiKey" ALTER COLUMN "prefix" SET NOT NULL;

-- Drop the plaintext column (and its unique index + secondary index) now.
-- `ApiKey_key_key` is a UNIQUE INDEX (Prisma's @unique), not a constraint.
DROP INDEX "ApiKey_key_key";
DROP INDEX "ApiKey_key_idx";
ALTER TABLE "ApiKey" DROP COLUMN "key";

CREATE UNIQUE INDEX "ApiKey_keyHash_key" ON "ApiKey"("keyHash");
