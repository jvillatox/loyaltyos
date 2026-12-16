// Post-run report for the §6 fan-out benchmark. Reads the metrics sampler CSV and
// the Postgres Event table to produce a per-step table: completed purchases, p50/
// p95/p99 commit→fan-out lag, queue-depth stability, and CPU per purchase
// (API + worker). The fan-out is async, so wait for the queue to drain before
// running this.
//
// Run:
//   DATABASE_URL=postgresql://loyaltyos:loyaltyos_dev@localhost:5434/loyaltyos_dev \
//     node benchmark/report.mjs samples.csv <runStartEpochMs> <steps> <stepSeconds>
//   e.g. node benchmark/report.mjs samples.csv 1734135000000 50,100,200,300,400 300
import { readFileSync } from "node:fs";
import pg from "pg";

// Prisma maps DateTime to `timestamp without time zone` and writes UTC wall-clock,
// but node-postgres parses `timestamp` as LOCAL time by default. Parse as UTC so
// the JS-side bucketing below aligns with the Date.now() run-start epochs.
pg.types.setTypeParser(1114, (str) => new Date(`${str}Z`));

const [OUT_CSV, runStartArg, stepsArg, stepSecondsArg] = process.argv.slice(2);
if (!OUT_CSV || !runStartArg || !stepsArg || !stepSecondsArg) {
  console.error("usage: report.mjs samples.csv runStartEpochMs steps stepSeconds");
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
const lines = csv.trim().split("\n").slice(1); // drop header
const samples = lines
  .map((l) => {
    const [epoch, apiCpu, workerCpu, waiting, active, failed, completed] = l.split(",");
    return {
      epoch: Number(epoch),
      apiCpu: apiCpu === "" ? null : Number(apiCpu),
      workerCpu: workerCpu === "" ? null : Number(workerCpu),
      waiting: waiting === "" ? null : Number(waiting),
    };
  })
  .filter((s) => Number.isFinite(s.epoch));

function cpuInWindow(a, b) {
  const inWin = samples.filter((s) => s.epoch >= a && s.epoch <= b);
  const first = inWin[0];
  const last = inWin[inWin.length - 1];
  if (!first || !last) return null;
  const api = first.apiCpu != null && last.apiCpu != null ? last.apiCpu - first.apiCpu : null;
  const worker =
    first.workerCpu != null && last.workerCpu != null ? last.workerCpu - first.workerCpu : null;
  return api == null || worker == null ? null : api + worker;
}

function waitingInWindow(a, b) {
  const inWin = samples.filter((s) => s.epoch >= a && s.epoch <= b && s.waiting != null);
  if (inWin.length === 0) return null;
  const first = inWin[0].waiting;
  const last = inWin[inWin.length - 1].waiting;
  const max = Math.max(...inWin.map((s) => s.waiting));
  return { first, last, max, delta: last - first, n: inWin.length };
}

// Lag distribution bucketed by processedAt into step windows (processedAt marks
// the request commit; fanoutCompletedAt is the fan-out completion).
const lagRows = await client.query(
  `SELECT "processedAt", "fanoutCompletedAt" FROM "Event"
   WHERE "processedAt" >= to_timestamp($1/1000.0) AND "fanoutCompletedAt" IS NOT NULL`,
  [runStart],
);

const perStep = steps.map((rate, i) => {
  const a = runStart + i * stepSeconds * 1000;
  const b = runStart + (i + 1) * stepSeconds * 1000;
  const lags = lagRows.rows
    .filter((r) => r.processedAt.getTime() >= a && r.processedAt.getTime() < b)
    .map((r) => (r.fanoutCompletedAt.getTime() - r.processedAt.getTime()) / 1000)
    .sort((x, y) => x - y);
  const pct = (p) => (lags.length ? lags[Math.min(lags.length - 1, Math.floor(p * lags.length))] : null);
  return { rate, a, b, count: lags.length, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99) };
});

// Backlog: events still unfanned-out at the end of the run.
const backlog = await client.query(
  `SELECT count(*)::int AS n FROM "Event" WHERE "processedAt" >= to_timestamp($1/1000.0) AND "fanoutCompletedAt" IS NULL`,
  [runStart],
);

console.log("step | completed | p50 lag (s) | p95 lag (s) | p99 lag (s) | queue first→last (max) | cpu/purchase (s)");
for (const s of perStep) {
  const w = waitingInWindow(s.a, s.b);
  const cpu = cpuInWindow(s.a, s.b);
  const queueStr = w ? `${w.first}→${w.last} (${w.max})` : "n/a";
  const cpuStr = cpu != null && s.count > 0 ? (cpu / s.count).toFixed(3) : "n/a";
  const fmt = (v) => (v == null ? "n/a" : v.toFixed(2));
  console.log(
    `${String(s.rate).padStart(4)} | ${String(s.count).padStart(9)} | ${fmt(s.p50).padStart(11)} | ${fmt(s.p95).padStart(11)} | ${fmt(s.p99).padStart(11)} | ${queueStr.padEnd(22)} | ${cpuStr}`,
  );
}
console.log(`backlog (unfanned at end): ${backlog.rows[0].n}`);
await client.end();
