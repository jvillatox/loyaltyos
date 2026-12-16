// Post-run report for the MAIN (in-process fan-out) baseline. Main has no
// `Event.fanoutCompletedAt` marker and no worker process, so completion is
// measured via each member's `lastActiveAt` (updated fire-and-forget after
// commit): a member whose fan-out has caught up has `lastActiveAt` ≈ its latest
// `processedAt`; a backlog shows as `lastActiveAt` lagging the latest event.
// CPU is the single API process (the sampler's worker column is empty on main).
//
// Run:
//   DATABASE_URL=postgresql://loyaltyos:loyaltyos_dev@localhost:5432/loyaltyos_dev \
//     node benchmark/main-report.mjs samples.csv <runStartEpochMs> <steps> <stepSeconds>
import { readFileSync } from "node:fs";
import pg from "pg";

// Prisma writes DateTime (`timestamp without time zone`) as UTC wall-clock;
// parse as UTC so the JS bucketing aligns with Date.now() run-start epochs.
pg.types.setTypeParser(1114, (str) => new Date(`${str}Z`));

const [OUT_CSV, runStartArg, stepsArg, stepSecondsArg] = process.argv.slice(2);
if (!OUT_CSV || !runStartArg || !stepsArg || !stepSecondsArg) {
  console.error("usage: main-report.mjs samples.csv runStartEpochMs steps stepSeconds");
  process.exit(1);
}
const runStart = Number(runStartArg);
const steps = stepsArg.split(",").map((s) => Number(s.trim()));
const stepSeconds = Number(stepSecondsArg);
const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) throw new Error("DATABASE_URL is required");

const { Client } = pg;
const client = new Client({ connectionString: dbUrl });
await client.connect();

const csv = readFileSync(OUT_CSV, "utf8");
const lines = csv.trim().split("\n").slice(1);
const samples = lines
  .map((l) => {
    const [epoch, apiCpu] = l.split(",");
    return { epoch: Number(epoch), apiCpu: apiCpu === "" ? null : Number(apiCpu) };
  })
  .filter((s) => Number.isFinite(s.epoch));

function cpuInWindow(a, b) {
  const inWin = samples.filter((s) => s.epoch >= a && s.epoch <= b);
  const first = inWin[0];
  const last = inWin[inWin.length - 1];
  if (!first || !last || first.apiCpu == null || last.apiCpu == null) return null;
  return last.apiCpu - first.apiCpu;
}

console.log("step | events | cpu/purchase (ms)");
for (let i = 0; i < steps.length; i++) {
  const a = runStart + i * stepSeconds * 1000;
  const b = runStart + (i + 1) * stepSeconds * 1000;
  const cnt = await client.query(
    `SELECT count(*)::int AS n FROM "Event"
     WHERE "processedAt" >= to_timestamp($1/1000.0) AND "processedAt" < to_timestamp($2/1000.0)`,
    [a, b],
  );
  const cpu = cpuInWindow(a, b);
  const cpuStr = cpu != null && cnt.rows[0].n > 0 ? (cpu / cnt.rows[0].n) * 1000 : null;
  console.log(
    `${String(steps[i]).padStart(4)} | ${String(cnt.rows[0].n).padStart(6)} | ${cpuStr != null ? cpuStr.toFixed(2) : "n/a"}`,
  );
}

// Completion lag: lastActiveAt - max(processedAt) per member (signed).
const lagRows = await client.query(
  `SELECT extract(epoch FROM (m."lastActiveAt" - e.mx))::float8 AS lag_s
   FROM "Member" m
   JOIN (SELECT "memberId", max("processedAt") AS mx FROM "Event"
         WHERE "processedAt" >= to_timestamp($1/1000.0) GROUP BY "memberId") e
     ON e."memberId" = m.id
   WHERE m."lastActiveAt" IS NOT NULL`,
  [runStart],
);
const lags = lagRows.rows
  .map((r) => Number(r.lag_s))
  .filter((x) => Number.isFinite(x))
  .sort((a, b) => a - b);
const pct = (p) => (lags.length ? lags[Math.min(lags.length - 1, Math.floor(p * lags.length))] : null);
const fmt = (v) => (v == null ? "n/a" : v.toFixed(2));

console.log(
  `lastActiveAt lag (s): p50=${fmt(pct(0.5))} p95=${fmt(pct(0.95))} p99=${fmt(pct(0.99))} max=${lags.length ? Math.max(...lags).toFixed(2) : "n/a"} (n=${lags.length}; ≥0 = caught up)`,
);

const tier = await client.query(
  `SELECT count(*)::int AS n FROM "MemberTier" WHERE "upgradedAt" >= to_timestamp($1/1000.0)`,
  [runStart],
);
const notif = await client.query(
  `SELECT count(*)::int AS n FROM "Notification" WHERE "createdAt" >= to_timestamp($1/1000.0)`,
  [runStart],
);
console.log(`tiers written: ${tier.rows[0].n}`);
console.log(`notifications created: ${notif.rows[0].n}`);

await client.end();
