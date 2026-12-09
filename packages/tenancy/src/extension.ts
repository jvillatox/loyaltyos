import type { PrismaClient } from "@loyaltyos/db";
import { Prisma } from "@loyaltyos/db";

import { getAmbientTx, getTenant } from "./context.js";
import { TenantContextMissing } from "./errors.js";
import type { TenantRlsMode } from "./mode.js";

// Global tables (docs/design/tenancy.md §3.2) read before tenant context exists
// (to establish it) or that are themselves the identity/tenant roots. Queries on
// these are exempt from the missing-context guard.
export const GLOBAL_MODELS: ReadonlySet<string> = new Set([
  "AdminUser",
  "Organization",
  "User",
  "OrganizationMembership",
  "PersonalAccessToken",
  "Session",
  "AdminSession",
  "MagicLinkToken",
  "MemberSessionToken",
  "ApiKey",
]);

export interface TenancyExtensionOptions {
  mode: TenantRlsMode | (() => TenantRlsMode);
  onMissingContext?: (model: string, operation: string) => void;
}

type PrismaTx = Prisma.TransactionClient;

// Set the tenant GUC for the current transaction. `is_local = true` makes it
// `SET LOCAL`-equivalent: it lives only for the transaction and is discarded at
// commit/rollback, which is what makes it safe across a shared connection pool.
const setContext = (organizationId: string) =>
  Prisma.sql`SELECT set_config('app.organization_id', ${organizationId}, true)`;

// Executes a model operation directly on the ambient transaction client
// (prototype A, docs/design/tenancy.md §6). `model` arrives from `$allOperations`
// in PascalCase ("Member") while the transaction client exposes camelCase model
// delegates ("member"), so lower-case the first letter to find the delegate.
function runOnAmbientModel(tx: PrismaTx, model: string, operation: string, args: unknown): unknown {
  const delegateKey = model.charAt(0).toLowerCase() + model.slice(1);
  const delegate = (tx as unknown as Record<string, unknown>)[delegateKey];
  const method = (delegate as Record<string, unknown>)[operation];
  return (method as (...a: unknown[]) => unknown).apply(delegate, [args]);
}

// Executes a raw query on the ambient transaction client. The extension hook
// `args` is a `RawQueryArgs` — either a `Sql` object (safe `$queryRaw`/`$executeRaw`
// with `Prisma.sql`/template) or a `[query, ...values]` tuple (the `Unsafe` call
// shape). Route each to the matching transaction-client method so a plain-string
// query is not mis-parsed as a `TemplateStringsArray`.
function runAmbientRaw(tx: PrismaTx, method: "$queryRaw" | "$executeRaw", args: unknown): unknown {
  const txAny = tx as unknown as Record<string, unknown>;
  if (Array.isArray(args)) {
    const unsafe = txAny[method === "$queryRaw" ? "$queryRawUnsafe" : "$executeRawUnsafe"] as (
      ...a: unknown[]
    ) => unknown;
    return unsafe.apply(tx, args);
  }
  const fn = txAny[method] as (...a: unknown[]) => unknown;
  return fn.call(tx, args);
}

// Wraps a Prisma client so that every tenant-scoped query carries the current
// tenant context as a transaction-local GUC (docs/design/tenancy.md §2.2):
//
//   * inside an interactive `$transaction`, `set_config` is issued once at the
//     start and every statement inherits it;
//   * a loose query outside any transaction is wrapped as a batch
//     `$transaction([set_config, query])`;
//   * `$queryRaw` / `$executeRaw` are wrapped the same way (they are not covered
//     by `$allModels`).
//
// Missing context is fail-visible: under `enforce` it throws
// `TenantContextMissing`, under `audit` it invokes `onMissingContext`, and global
// tables are always exempt.
export function createTenantPrismaClient<T extends PrismaClient>(
  base: T,
  options: TenancyExtensionOptions,
): T {
  const resolveMode = typeof options.mode === "function" ? options.mode : () => options.mode;

  // Under `off` the extension is a pure pass-through: no set_config, no wrapping,
  // no missing-context guard. This keeps the default deployment behaviorally
  // identical to an un-extended client (and cheap — no extra transaction per query).
  const isActive = () => resolveMode() !== "off";

  function guardMissingContext(model: string, operation: string): void {
    const mode = resolveMode();
    if (mode === "enforce") throw new TenantContextMissing(model);
    if (mode === "audit") options.onMissingContext?.(model, operation);
  }

  // Guard a single model operation against missing context, exempting the global
  // tables (docs/design/tenancy.md §3.2). Shared by the loose-query path and the
  // transaction-client proxy so the two can't drift apart.
  function guardModel(model: string, operation: string): void {
    if (GLOBAL_MODELS.has(model)) return;
    guardMissingContext(model, operation);
  }

  // Raw query methods on a transaction client are tenant-scoped (§2.2 point 3),
  // with no global exemption — mirroring the `$queryRaw`/`$executeRaw` handlers.
  const RAW_TX_METHODS = new Set([
    "$queryRaw",
    "$queryRawUnsafe",
    "$executeRaw",
    "$executeRawUnsafe",
  ]);

  // Wraps the transaction client handed to an interactive `$transaction` callback
  // so the fail-visible guard still applies when there is no tenant context. The
  // base client's transaction client is un-extended, so its queries would bypass
  // `$allOperations`; the proxy restores the guard per model:
  //   * a tenant-scoped model throws (`enforce`) or logs (`audit`);
  //   * a global model (§3.2) passes through.
  // Model delegate names are camelCase while GLOBAL_MODELS holds PascalCase model
  // names, so capitalize the property to look it up.
  function guardTransactionClient<Tx extends PrismaTx>(tx: Tx): Tx {
    return new Proxy(tx, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (value === null || value === undefined) return value;

        if (typeof prop === "string" && RAW_TX_METHODS.has(prop)) {
          const method = value as (...a: unknown[]) => unknown;
          return (...args: unknown[]) => {
            guardMissingContext(prop, prop);
            return method.apply(target, args);
          };
        }

        // Model delegates are plain objects exposing the query methods.
        if (typeof value === "object") {
          const modelName =
            typeof prop === "string" ? prop.charAt(0).toUpperCase() + prop.slice(1) : "";
          return new Proxy(value, {
            get(mTarget, mProp, mReceiver) {
              const method: unknown = Reflect.get(mTarget, mProp, mReceiver);
              if (typeof method !== "function") return method;
              return (...args: unknown[]) => {
                guardModel(modelName, String(mProp));
                return (method as (...a: unknown[]) => unknown).apply(mTarget, args);
              };
            },
          });
        }

        return value;
      },
    });
  }

  function wrapWithContext(queryPromise: Prisma.PrismaPromise<unknown>) {
    const ctx = getTenant();
    // `ctx` is known non-undefined at every call site below, but keep the guard
    // for clarity; the caller only invokes this after checking context.
    if (!ctx) return queryPromise;
    return base
      .$transaction([base.$executeRaw(setContext(ctx.organizationId)), queryPromise])
      .then((results) => results[1]);
  }

  // The extension is applied to the base client; the resulting client is cast back
  // to the base type so callers keep the full PrismaClient surface (overloads and
  // return types) unchanged.
  return base.$extends({
    name: "tenancy-context",
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (!isActive()) return query(args);
          const ambientTx = getAmbientTx();
          if (ambientTx)
            return runOnAmbientModel(ambientTx, String(model), String(operation), args);
          const modelName = String(model);
          if (!getTenant()) {
            guardModel(modelName, String(operation));
            return query(args);
          }
          return wrapWithContext(query(args));
        },
      },
      async $queryRaw({ args, query }) {
        if (!isActive()) return query(args);
        const ambientTx = getAmbientTx();
        if (ambientTx) return runAmbientRaw(ambientTx, "$queryRaw", args);
        if (!getTenant()) {
          guardMissingContext("$queryRaw", "$queryRaw");
          return query(args);
        }
        return wrapWithContext(query(args));
      },
      async $executeRaw({ args, query }) {
        if (!isActive()) return query(args);
        const ambientTx = getAmbientTx();
        if (ambientTx) return runAmbientRaw(ambientTx, "$executeRaw", args);
        if (!getTenant()) {
          guardMissingContext("$executeRaw", "$executeRaw");
          return query(args);
        }
        return wrapWithContext(query(args));
      },
    },
    client: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async $transaction(...args: any[]) {
        const run = base.$transaction.bind(base) as (...a: unknown[]) => Promise<unknown>;
        const rest = args as unknown[];
        if (!isActive()) {
          return run(...rest);
        }

        // Inside an ambient transaction (prototype A): nest the interactive
        // transaction as a SAVEPOINT (Prisma 7.5+) instead of opening a second
        // connection. The ledger uses this to stay atomic per operation. The
        // batch form is not used under an ambient tx — those promises are already
        // bound to it — so only the interactive callback is routed here.
        const ambientTx = getAmbientTx();
        if (ambientTx) {
          const fn = rest[0] as (tx: PrismaTx) => Promise<unknown>;
          return (ambientTx.$transaction as (...a: unknown[]) => Promise<unknown>)(fn, rest[1]);
        }

        const ctx = getTenant();
        const first = rest[0];
        const second = rest[1];

        // Batch form: `$transaction([...promises])`.
        if (Array.isArray(first)) {
          const queries = first as Prisma.PrismaPromise<unknown>[];
          if (!ctx) return run(queries, second);
          return run([base.$executeRaw(setContext(ctx.organizationId)), ...queries], second);
        }

        // Interactive form: `$transaction(async (tx) => ...)`.
        const fn = first as (tx: PrismaTx) => Promise<unknown>;
        if (!ctx) {
          // No tenant context: the guard must still reach the queries inside the
          // transaction. Run the callback with a guarded `tx` so a tenant-scoped
          // query fails loudly (`enforce`) or logs (`audit`), while global tables
          // (§3.2) pass through — e.g. the admin-login transaction, which touches
          // only identity/tenant-root tables without context.
          return run(async (tx: PrismaTx) => fn(guardTransactionClient(tx)), second);
        }
        return run(async (tx: PrismaTx) => {
          await tx.$executeRaw(setContext(ctx.organizationId));
          return fn(tx);
        }, second);
      },
    },
  }) as unknown as T;
}
