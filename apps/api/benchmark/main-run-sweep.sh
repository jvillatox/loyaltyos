#!/usr/bin/env bash
# Main (in-process fan-out) variant of run-sweep.sh for the §6 fan-out benchmark.
# Main has no `fanoutCompletedAt` column and no worker process, so completion is
# detected via `lastActiveAt` (updated fire-and-forget after commit): a member is
# caught up when its `lastActiveAt` is not null and >= its max `processedAt`.
# Assumes the latency proxy (:5434) and main API (:3002) are already running.
#
# Usage: ./benchmark/main-run-sweep.sh <outPrefix> <membersFile> <steps> [stepSeconds=300]
set -euo pipefail

OUT="${1:?usage: main-run-sweep.sh outPrefix membersFile steps [stepSeconds]}"
MEMBERS_FILE="${2:?usage: main-run-sweep.sh outPrefix membersFile steps [stepSeconds]}"
STEPS="${3:?usage: main-run-sweep.sh outPrefix membersFile steps [stepSeconds]}"
STEP_SECONDS="${4:-300}"

CSV="/tmp/${OUT}-samples.csv"
SAMPLER_LOG="/tmp/${OUT}-sampler.log"
K6_LOG="/tmp/${OUT}-k6.log"

./benchmark/reset.sh >/dev/null 2>&1

RUN_START=$(node -e "console.log(Date.now())")
echo "run_start=$RUN_START" | tee "/tmp/${OUT}-run-start.txt"

node benchmark/metrics-sampler.mjs "$CSV" 10000 benchmark >"$SAMPLER_LOG" 2>&1 &
SAMPLER=$!
trap 'kill "$SAMPLER" 2>/dev/null || true' EXIT

k6 run benchmark/events-constant-rate.js \
  -e BASE_URL=http://localhost:3002 \
  -e API_KEY=bench-key \
  -e "MEMBERS_FILE=${MEMBERS_FILE}" \
  -e "STEPS=${STEPS}" \
  -e "STEP_SECONDS=${STEP_SECONDS}" >"$K6_LOG" 2>&1

# Wait for in-process fan-out to catch up: no member with a post-runStart event
# should still have lastActiveAt null or behind its latest event. The drain
# duration (k6 end → caught up) is the backlog signal: the in-process fire-and-
# forget callbacks run in the API event loop, so under load they trail the
# commit and drain only once the request backlog clears.
K6_END=$(node -e "console.log(Date.now())")
echo "k6_end=$K6_END"
echo "waiting for fan-out to catch up..."
for _ in $(seq 1 120); do
  BACKLOG=$(PGPASSWORD=loyaltyos_dev psql -h localhost -U loyaltyos -d loyaltyos_dev -tAc \
    "SELECT count(*) FROM \"Member\" m
     JOIN (SELECT \"memberId\", max(\"processedAt\") AS mx FROM \"Event\"
           WHERE \"processedAt\" >= to_timestamp(${RUN_START}/1000.0) GROUP BY \"memberId\") e
       ON e.\"memberId\" = m.id
     WHERE m.\"lastActiveAt\" IS NULL OR m.\"lastActiveAt\" < e.mx" 2>/dev/null || echo 1)
  if [ "${BACKLOG:-1}" = "0" ]; then
    echo "caught up"
    break
  fi
  sleep 2
done
DRAIN_END=$(node -e "console.log(Date.now())")
echo "drain_end=$DRAIN_END"
echo "drain_duration_ms=$((DRAIN_END - K6_END))"

kill "$SAMPLER" 2>/dev/null || true
trap - EXIT
echo "done. run_start=$RUN_START  csv=$CSV"
