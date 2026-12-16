#!/usr/bin/env bash
# Run one constant-arrival-rate sweep (off or audit) for the §6 fan-out benchmark.
# Assumes the latency proxy (:5434), API (:3002) and worker (:3003) are already
# running for the target mode. Resets the DB, samples metrics through the run,
# waits for the fan-out queue to drain, then prints the run_start epoch (ms) for
# benchmark/report.mjs.
#
# Usage: ./benchmark/run-sweep.sh <outPrefix> <steps> [stepSeconds=300]
set -euo pipefail

OUT="${1:?usage: run-sweep.sh outPrefix steps [stepSeconds]}"
STEPS="${2:?usage: run-sweep.sh outPrefix steps [stepSeconds]}"
STEP_SECONDS="${3:-300}"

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
  -e MEMBERS_FILE=members.json \
  -e "STEPS=${STEPS}" \
  -e "STEP_SECONDS=${STEP_SECONDS}" >"$K6_LOG" 2>&1

# Wait for the fan-out queue to drain before stopping the sampler. The gauge is
# refreshed only every 15s, so poll the DB directly for unfanned events.
echo "waiting for fan-out queue to drain..."
for _ in $(seq 1 120); do
  UNFANNED=$(PGPASSWORD=loyaltyos_dev psql -h localhost -U loyaltyos -d loyaltyos_dev -tAc \
    "SELECT count(*) FROM \"Event\" WHERE \"processedAt\" >= to_timestamp(${RUN_START}/1000.0) AND \"fanoutCompletedAt\" IS NULL" 2>/dev/null || echo 1)
  if [ "${UNFANNED:-1}" = "0" ]; then
    echo "drained"
    break
  fi
  sleep 2
done

kill "$SAMPLER" 2>/dev/null || true
trap - EXIT
echo "done. run_start=$RUN_START  csv=$CSV"
