// Phase 3e fan-out benchmark — open-loop constant-arrival-rate POST /api/v1/events
// (docs/design/tenancy.md §6). Unlike events.js (closed-loop, latency-bound), this
// drives a *fixed* arrival rate and lets the API/worker either keep up or fall
// behind, so the sustainable end-to-end rate (queue stable, p95 lag bounded) is
// measurable. Each step is a separate `constant-arrival-rate` scenario staggered
// by `startTime`, so one run produces the full increasing-rate sweep.
//
// Run:
//   k6 run events-constant-rate.js \
//     -e BASE_URL=http://localhost:3000 \
//     -e API_KEY=bench-key \
//     -e MEMBERS_FILE=members.json \
//     -e STEPS=50,100,200,300,400 \
//     -e STEP_SECONDS=300
//
// The per-scenario p95 latency appears in the k6 summary as
// `http_req_duration{scenario:rate<step>}` (use `k6 run --summary-trend-stats
// p(95)` or export JSON with `K6_SUMMARY_EXPORT`).

import http from "k6/http";
import { check } from "k6";
import exec from "k6/execution";
import { SharedArray } from "k6/data";

const BASE_URL = (__ENV.BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
const API_KEY = __ENV.API_KEY;
const MEMBERS_FILE = __ENV.MEMBERS_FILE || "members.json";
const EVENT_TYPE = __ENV.EVENT_TYPE || "purchase";
const AMOUNT = Number(__ENV.AMOUNT || 100);
const STEP_SECONDS = Number(__ENV.STEP_SECONDS || 300);
const STEPS = (__ENV.STEPS || "50,100,200,300,400")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);

if (!API_KEY) {
  throw new Error("API_KEY is required (an active API key scoped to the benchmark program)");
}
if (STEPS.length === 0) {
  throw new Error("STEPS must be a comma-separated list of positive rates");
}

// 50 round-robin member IDs so no single PointAccount becomes the hot row.
const members = new SharedArray("members", () => JSON.parse(open(MEMBERS_FILE)));

const scenarios = {};
STEPS.forEach((rate, i) => {
  scenarios[`rate${rate}`] = {
    executor: "constant-arrival-rate",
    rate,
    timeUnit: "1s",
    duration: `${STEP_SECONDS}s`,
    // Pre-allocate enough VUs for ~0.5 s of in-flight work; maxVUs gives headroom
    // if latency spikes so k6 can spin up more VUs instead of queueing requests.
    preAllocatedVUs: Math.max(20, Math.ceil(rate * 0.5)),
    maxVUs: Math.max(100, Math.ceil(rate * 4)),
    startTime: `${i * STEP_SECONDS}s`,
    exec: "postEvent",
  };
});

export const options = {
  scenarios,
  thresholds: {
    http_req_failed: ["rate<0.01"],
  },
};

export function postEvent() {
  const memberId = members[__VU % members.length];
  // Globally unique Idempotency-Key: scenario name disambiguates steps, and
  // (VU, iterationInTest) is unique within a scenario.
  const idempotencyKey = `${exec.scenario.name}-${__VU}-${exec.scenario.iterationInTest}`;

  const res = http.post(
    `${BASE_URL}/api/v1/events`,
    JSON.stringify({
      type: EVENT_TYPE,
      memberId,
      payload: { amount: AMOUNT, source: "benchmark" },
    }),
    {
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
        "X-Api-Key": API_KEY,
      },
    },
  );

  // POST /events returns 201 on a newly-created event (200 is an idempotent replay).
  check(res, {
    "status 201": (r) => r.status === 201,
    "no 5xx": (r) => r.status < 500,
  });
}
