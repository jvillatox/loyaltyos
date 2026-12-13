#!/usr/bin/env bash
# Reset the dev database + Redis to a clean pre-benchmark state so each run
# (off vs audit) starts from identical data: no fan-out/ledger rows and every
# PointAccount zeroed. Run before each benchmark mode.
set -euo pipefail

PGPASSWORD=loyaltyos_dev psql -h localhost -U loyaltyos -d loyaltyos_dev <<'SQL'
DELETE FROM "Notification";
DELETE FROM "MemberTier";
DELETE FROM "MemberBadge";
DELETE FROM "PointTransaction";
DELETE FROM "Event";
DELETE FROM "AuditLog";
UPDATE "PointAccount" SET "balance" = 0, "totalEarned" = 0, "pendingBalance" = 0;
SQL

docker exec loyaltyos-redis-1 redis-cli FLUSHDB >/dev/null

echo "benchmark data reset (DB + Redis)"
