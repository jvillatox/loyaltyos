// Prototype A benchmark — closed-loop POST /api/v1/events (docs/design/tenancy.md §6).
//
// Measures the cost of the ambient-transaction mechanism against the `off`
// baseline. The generator is closed-loop: a fixed number of VUs each hold one
// request in flight, so throughput ≈ concurrency / mean latency and p95 is the
// headline number. Run the SAME script against `TENANCY_RLS=off` (pre/post) and
// against the mechanism-enabled build; a regression in `off` blocks the merge.
//
// Run:
//   k6 run events.js \
//     -e BASE_URL=http://localhost:3000 \
//     -e API_KEY=<active api key scoped to the benchmark program> \
//     -e MEMBERS_FILE=members.json
//
// Prerequisites (documented in docs/design/tenancy.md §6):
//   * `members.json` — a JSON array of 50 member IDs that belong to the program
//     the API key is scoped to, so the ledger contention pattern is realistic
//     (50 round-robin PointAccount rows, not one hot row). The member IDs must
//     already exist; `points.earn` creates the PointAccount on first earn.
//   * The API runs from the compiled `dist` bundle (NODE_ENV=production,
//     LOG_LEVEL=warn), with a Prisma pool `connection_limit=20`.
//   * For the 1 ms one-way latency numbers, route Postgres through a TCP proxy
//     that adds 1 ms per segment (e.g. `tc qdisc` or a small userspace proxy).

import http from "k6/http";
import { check } from "k6";
import exec from "k6/execution";
import { SharedArray } from "k6/data";

const BASE_URL = (__ENV.BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
const API_KEY = __ENV.API_KEY;
const MEMBERS_FILE = __ENV.MEMBERS_FILE || "members.json";
const EVENT_TYPE = __ENV.EVENT_TYPE || "purchase";
const AMOUNT = Number(__ENV.AMOUNT || 100);

if (!API_KEY) {
  throw new Error("API_KEY is required (an active API key scoped to the benchmark program)");
}

// 50 round-robin member IDs. `__VU % members.length` spreads the load across all
// 50 members under both C10 and C20 so no single PointAccount becomes the hot row.
const members = new SharedArray("members", () => JSON.parse(open(MEMBERS_FILE)));

// Two scenarios so a single run produces the C10 and C20 columns of the §6 table.
// The C20 scenario starts after C10 finishes, keeping the two measurements clean
// (no overlap inflates the C10 tail).
export const options = {
  scenarios: {
    c10: {
      executor: "constant-vus",
      vus: Number(__ENV.C10_VUS || 10),
      duration: __ENV.C10_DURATION || "60s",
      exec: "postEvent",
    },
    c20: {
      executor: "constant-vus",
      vus: Number(__ENV.C20_VUS || 20),
      startTime: __ENV.C20_START || "70s",
      duration: __ENV.C20_DURATION || "60s",
      exec: "postEvent",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
  },
};

export function postEvent() {
  const memberId = members[__VU % members.length];
  // Globally unique Idempotency-Key per request (closed-loop: one request per
  // iteration). `iterationInTest` is the monotonic global counter, so the key is
  // unique across VUs and iterations — no idempotent replays pollute the run.
  const idempotencyKey = `${__VU}-${exec.scenario.iterationInTest}`;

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

  check(res, {
    "status 200": (r) => r.status === 200,
    "no 5xx": (r) => r.status < 500,
  });
}
