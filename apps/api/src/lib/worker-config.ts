// Central place for worker concurrency + DB pool sizing, so the fan-out worker's
// BullMQ concurrency and its Prisma connection budget stay coherent with each
// other. Background workers use a pool separate from the API's own pool; the
// worker pool must be large enough that every concurrently-running job can grab
// a connection without starving the others.
const DEFAULT_FANOUT_CONCURRENCY = 10;

export function resolveFanoutWorkerConcurrency(): number {
  const raw = process.env.FANOUT_WORKER_CONCURRENCY;
  const value = raw === undefined || raw === "" ? 0 : Number(raw);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_FANOUT_CONCURRENCY;
}

// Each fan-out job runs inside a single interactive `db.$transaction`, but the
// fan-out worker may still issue auxiliary queries (organization lookup, stale
// sweep) outside that transaction. Budget `concurrency + 5` so there is always
// headroom above the maximum in-flight fan-outs.
export function resolveWorkerPoolSize(): number {
  const raw = process.env.WORKER_DB_POOL_SIZE;
  const value = raw === undefined || raw === "" ? 0 : Number(raw);
  if (Number.isInteger(value) && value > 0) {
    return value;
  }
  return resolveFanoutWorkerConcurrency() + 5;
}
