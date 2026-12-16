import { AsyncLocalStorage } from "node:async_hooks";

import type { Prisma } from "@loyaltyos/db";

// Request/job-scoped tenant context (docs/design/tenancy.md §2.2). Carried through
// the async call chain by AsyncLocalStorage so the Prisma extension can resolve the
// current organization without threading a parameter through every service.
export interface TenantContext {
  organizationId: string;
  programId?: string;
}

const tenantStorage = new AsyncLocalStorage<TenantContext | undefined>();

// Fire-and-forget work to run after the ambient transaction commits (prototype A,
// docs/design/tenancy.md §6). Queued by `runAfterCommit` and drained by the
// deferred-commit plugin once the commit succeeds; discarded on rollback.
export type AfterCommitTask = () => void | Promise<void>;

interface AmbientTxScope {
  tx: Prisma.TransactionClient;
  afterCommit: AfterCommitTask[];
}

// Holds the ambient transaction handle while a request is running inside one
// (prototype A, docs/design/tenancy.md §6). A separate store from `tenantStorage`
// so the two can be scoped independently: `runDetached` clears only this slot,
// keeping the tenant context (and thus the batch-per-query set_config wrapping).
const ambientTxStorage = new AsyncLocalStorage<AmbientTxScope | undefined>();

function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    value != null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as Promise<T>).then === "function"
  );
}

// Runs `fn` with `ctx` visible to `getTenant()`/`requireTenant()` for the whole
// (possibly async) duration of the call. When `fn` returns a promise we re-wrap it
// inside the AsyncLocalStorage scope so the context survives until it settles:
// Prisma's `query`-component interceptors fire when the promise is awaited (which
// happens outside `run()`), and would otherwise observe no tenant context.
export function runWithTenant<T>(ctx: TenantContext, fn: () => T | Promise<T>): T | Promise<T> {
  return tenantStorage.run(ctx, () => {
    const result = fn();
    if (!isThenable(result)) return result;
    return Promise.resolve(result);
  });
}

// Returns the current tenant context, or `undefined` outside a `runWithTenant` scope.
export function getTenant(): TenantContext | undefined {
  return tenantStorage.getStore();
}

// Returns the current tenant context or throws when there is none. Use in code that
// must only run inside an established tenant scope (e.g. worker sweeps).
export function requireTenant(): TenantContext {
  const ctx = tenantStorage.getStore();
  if (!ctx) {
    throw new Error("No tenant context in scope — wrap the call in runWithTenant(...)");
  }
  return ctx;
}

// Runs `fn` with `tx` (and an after-commit queue) visible to `getAmbientTx()` /
// `runAfterCommit()` for the whole (possibly async) duration of the call. Mirrors
// `runWithTenant`'s promise re-wrap so the handle survives `await` points in the
// handler. The caller owns `afterCommit` so it can drain the queue once the
// transaction commits.
export function runWithAmbientTx<T>(
  tx: Prisma.TransactionClient,
  afterCommit: AfterCommitTask[],
  fn: () => T | Promise<T>,
): T | Promise<T> {
  return ambientTxStorage.run({ tx, afterCommit }, () => {
    const result = fn();
    if (!isThenable(result)) return result;
    return Promise.resolve(result);
  });
}

// Returns the current ambient transaction handle, or `undefined` outside a
// `runWithAmbientTx` scope. When set, the tenancy extension routes queries onto
// this transaction instead of wrapping each in its own `set_config` transaction.
export function getAmbientTx(): Prisma.TransactionClient | undefined {
  return ambientTxStorage.getStore()?.tx;
}

// Schedules `fn` to run after the ambient transaction commits. Inside an ambient
// transaction the task is queued (and discarded on rollback); outside one it runs
// immediately, preserving today's fire-and-forget behavior in `off` mode.
export function runAfterCommit(fn: AfterCommitTask): void {
  const scope = ambientTxStorage.getStore();
  if (!scope) {
    // Off mode (no ambient transaction): run immediately. Fire-and-forget, but a
    // rejection must never go unhandled — that would crash the process on Node's
    // default throw policy. Log as a last resort; the API's own drain attaches a
    // richer handler with metrics, and the process guard is the final safety net.
    const result = fn();
    if (isThenable(result)) {
      result.catch((err: unknown) => {
        console.error("[tenancy] after-commit task rejected (off mode):", err);
      });
    }
    return;
  }
  scope.afterCommit.push(fn);
}

// Runs `fn` with the ambient-transaction slot cleared. Escapes an ambient
// transaction so the work runs on its own connection (batch-per-query), still
// tenant-scoped via `getTenant()`.
export function runDetached<T>(fn: () => T | Promise<T>): T | Promise<T> {
  return ambientTxStorage.run(undefined, () => {
    const result = fn();
    if (!isThenable(result)) return result;
    return Promise.resolve(result);
  });
}
