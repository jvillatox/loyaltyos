// Background sampler for the §6 fan-out benchmark. Polls the API /metrics and
// worker /metrics every INTERVAL seconds and appends one CSV row per sample:
//   epoch, api_cpu, worker_cpu, fanout_waiting, fanout_active, fanout_failed, fanout_completed
// CPU is cumulative process CPU seconds (nodejs_process_cpu_seconds_total); the
// queue gauges come from the API's bullmq_queue_depth. Run until killed (SIGINT).
//
// Run:
//   node benchmark/metrics-sampler.mjs samples.csv [intervalMs=10000] [metricsToken]
import { appendFileSync } from "node:fs";

const OUT = process.argv[2] ?? "samples.csv";
const INTERVAL = Number(process.argv[3] ?? 10000);
const TOKEN = process.argv[4] ?? process.env.METRICS_TOKEN ?? "";
const API = process.env.API_METRICS_URL ?? "http://localhost:3002/metrics";
const WORKER = process.env.WORKER_METRICS_URL ?? "http://localhost:3003/metrics";

function scrape(url, token) {
  return fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
}

function extract(text, linePrefix) {
  const line = text.split("\n").find((l) => l.startsWith(linePrefix));
  if (!line) return null;
  // Prometheus format is `name{labels} value` (or `name value`); the value is
  // always the last whitespace-separated token.
  const parts = line.trim().split(/\s+/);
  return Number(parts[parts.length - 1]);
}

function gauge(text, name, labelValue) {
  // Find the line `name{queue="labelValue"} value` and return the value.
  const line = text
    .split("\n")
    .find((l) => l.startsWith(`${name}{`) && l.includes(`queue="${labelValue}"`));
  if (!line) return null;
  return Number(line.slice(line.lastIndexOf("}") + 1).trim());
}

async function sample() {
  const epoch = Date.now();
  let apiCpu = null;
  let workerCpu = null;
  let waiting = null;
  let active = null;
  let failed = null;
  let completed = null;

  try {
    const apiRes = await scrape(API, TOKEN);
    if (apiRes.ok) {
      const apiText = await apiRes.text();
      apiCpu = extract(apiText, "nodejs_process_cpu_seconds_total");
      waiting = gauge(apiText, "bullmq_queue_depth", "events.fanout_waiting");
      active = gauge(apiText, "bullmq_queue_depth", "events.fanout_active");
      failed = gauge(apiText, "bullmq_queue_depth", "events.fanout_failed");
      completed = gauge(apiText, "bullmq_queue_depth", "events.fanout_completed");
    }
  } catch {
    /* API not up yet */
  }

  try {
    const workerRes = await scrape(WORKER, "");
    if (workerRes.ok) {
      const workerText = await workerRes.text();
      workerCpu = extract(workerText, "nodejs_process_cpu_seconds_total");
    }
  } catch {
    /* worker not up yet */
  }

  const row = [epoch, apiCpu, workerCpu, waiting, active, failed, completed]
    .map((v) => (v === null || v === undefined ? "" : v))
    .join(",");
  appendFileSync(OUT, row + "\n");
}

appendFileSync(OUT, "epoch,api_cpu,worker_cpu,fanout_waiting,fanout_active,fanout_failed,fanout_completed\n");
console.log(`sampler -> ${OUT} every ${INTERVAL}ms (API ${API}, worker ${WORKER})`);
await sample();
setInterval(sample, INTERVAL);
