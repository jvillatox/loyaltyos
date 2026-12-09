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

// Holds the ambient transaction handle while a request is running inside one
// (prototype A, docs/design/tenancy.md §6). A separate store from `tenantStorage`
// so the two can be scoped independently: `runDetached` clears only this slot,
// keeping the tenant context (and thus the batch-per-query set_config wrapping).
const ambientTxStorage = new AsyncLocalStorage<Prisma.TransactionClient | undefined>();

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

// Runs `fn` with `tx` visible to `getAmbientTx()` for the whole (possibly async)
// duration of the call. Mirrors `runWithTenant`'s promise re-wrap so the handle
// survives `await` points in the handler.
export function runWithAmbientTx<T>(
  tx: Prisma.TransactionClient,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  return ambientTxStorage.run(tx, () => {
    const result = fn();
    if (!isThenable(result)) return result;
    return Promise.resolve(result);
  });
}

// Returns the current ambient transaction handle, or `undefined` outside a
// `runWithAmbientTx` scope. When set, the tenancy extension routes queries onto
// this transaction instead of wrapping each in its own `set_config` transaction.
export function getAmbientTx(): Prisma.TransactionClient | undefined {
  return ambientTxStorage.getStore();
}

// Runs `fn` with the ambient-transaction slot cleared. Fire-and-forget work that
// outlives the request (notifications, tier/badge evaluation, best-effort writes)
// runs detached so it does not target an ambient transaction that has already
// committed; it falls back to the batch-per-query path, still tenant-scoped via
// `getTenant()`.
export function runDetached<T>(fn: () => T | Promise<T>): T | Promise<T> {
  return ambientTxStorage.run(undefined, () => {
    const result = fn();
    if (!isThenable(result)) return result;
    return Promise.resolve(result);
  });
}
