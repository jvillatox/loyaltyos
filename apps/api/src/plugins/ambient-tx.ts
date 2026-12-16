import {
  type AfterCommitTask,
  getTenant,
  resolveTenantRlsMode,
  runDetached,
  runWithAmbientTx,
  runWithTenant,
  type TenantContext,
} from "@loyaltyos/tenancy";
import type { FastifyInstance, FastifyRequest } from "fastify";
import fp from "fastify-plugin";

import { prisma } from "../db.js";
import { getBusinessMetrics } from "../lib/business-metrics.js";

// Prototype A tenancy (docs/design/tenancy.md §6): one ambient transaction per
// request for an opt-in set of high-volume, database-only routes. The ambient
// transaction carries a single `set_config('app.organization_id', …, true)` issued
// by the tenancy extension, and every query in the handler routes onto it instead
// of wrapping itself in its own `set_config` transaction.

// Opt-in route set. Each entry is reviewed to contain no external HTTP and no
// caught DB error (P2002 / idempotency) outside a savepoint. New routes default to
// batch-per-query; adding one here is a deliberate, reviewed decision (asserted by
// the contract test). Routes are matched by Fastify method + resolved URL.
export const AMBIENT_ROUTES: readonly { method: string; url: string }[] = [
  { method: "POST", url: "/api/v1/events" },
  { method: "GET", url: "/api/v1/members" },
  { method: "GET", url: "/api/v1/members/:id" },
  { method: "GET", url: "/api/v1/members/me" },
  { method: "GET", url: "/api/v1/rewards" },
  { method: "GET", url: "/api/v1/rewards/:id" },
];

function isAmbientRoute(request: FastifyRequest): boolean {
  const url = request.routeOptions.url ?? "";
  return AMBIENT_ROUTES.some((r) => r.method === request.method && r.url === url);
}

// SET LOCAL cannot take bind parameters, so both timeouts are parsed to a safe
// integer here and inlined into the statement. These are the DB backstop that
// bounds any ambient transaction a bug leaves open (or stalls on a forgotten
// external call): `statement_timeout` caps a single query, and
// `idle_in_transaction_session_timeout` caps the gap between statements.
function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

const statementTimeoutMs = () => positiveIntFromEnv("TENANCY_TX_STATEMENT_TIMEOUT_MS", 5_000);
const idleInTransactionTimeoutMs = () => positiveIntFromEnv("TENANCY_TX_IDLE_TIMEOUT_MS", 10_000);

interface AmbientTxHandle {
  tenant: TenantContext;
  gatingResolve: () => void;
  gatingReject: (err: unknown) => void;
  completion: Promise<void>;
  afterCommit: AfterCommitTask[];
}

// Fastify 5 rejects reference-type request decorators (shared across requests), so
// the per-request handle lives in a WeakMap keyed by the request.
const ambientTxHandles = new WeakMap<FastifyRequest, AmbientTxHandle>();

function ambientTxPluginImpl(app: FastifyInstance): void {
  app.addHook("preHandler", (request, _reply, done) => {
    if (resolveTenantRlsMode() === "off") {
      done();
      return;
    }
    if (!getTenant() || !isAmbientRoute(request)) {
      done();
      return;
    }
    const tenant = getTenant()!;

    let gatingResolve!: () => void;
    let gatingReject!: (err: unknown) => void;
    const gating = new Promise<void>((resolve, reject) => {
      gatingResolve = resolve;
      gatingReject = reject;
    });

    // `done` may only be called once; the transaction can settle before the
    // handler starts (open failure) or after (rollback), so guard both.
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        done();
      }
    };
    const fail = (err: unknown) => {
      if (!settled) {
        settled = true;
        done(err as Error);
      }
    };

    // Work queued by runAfterCommit during the handler. Drained only after the
    // commit succeeds (onSend); discarded when the transaction rolls back.
    const afterCommit: AfterCommitTask[] = [];

    // The extension's interactive $transaction path issues set_config from the
    // ambient tenant context; we add the two backstop timeouts, then run the rest
    // of the request inside the ambient-tx scope. `finish()` (= done()) is invoked
    // synchronously inside runWithAmbientTx so the AsyncLocalStorage context
    // propagates to the handler, then `await gating` keeps the transaction open
    // until onSend (commit) or onError (rollback).
    const completion = prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${String(statementTimeoutMs())}`);
        await tx.$executeRawUnsafe(
          `SET LOCAL idle_in_transaction_session_timeout = ${String(idleInTransactionTimeoutMs())}`,
        );
        await runWithAmbientTx(tx, afterCommit, async () => {
          finish();
          await gating;
        });
      })
      .then(() => undefined);

    ambientTxHandles.set(request, { tenant, gatingResolve, gatingReject, completion, afterCommit });

    // Only reached when the transaction fails before the handler starts (done()
    // not yet called); otherwise onError has already driven the rollback.
    completion.catch(fail);
  });

  app.addHook("onSend", async (request) => {
    const handle = ambientTxHandles.get(request);
    if (!handle) return;
    handle.gatingResolve();
    try {
      await handle.completion;
    } catch (err) {
      // The ambient transaction failed to commit (or to open). Re-throw so the
      // error handler maps it: pool exhaustion (P2024/P2028) → 503, anything else
      // → 500. Log here with the ambient-transaction context (the error handler
      // also logs the 5xx, but without this framing). The client must see a clear
      // code — never a 2xx — and the process must stay alive. The after-commit
      // tasks are discarded on rollback, so the drain below is skipped.
      request.log.error({ err }, "ambient transaction failed to commit");
      throw err;
    }
    // Commit succeeded: run the after-commit tasks. Fire-and-forget (not awaited)
    // so the response is not blocked. Each task runs after the request's tenant
    // scope has ended and after the ambient transaction has committed, so
    // re-establish the tenant context and clear the ambient slot — otherwise they
    // would route onto the committed transaction. A rejection is caught, logged,
    // and counted so it never becomes an unhandled rejection that crashes the
    // process (previously `void runWithTenant(...)` had no `.catch`).
    for (const task of handle.afterCommit) {
      void Promise.resolve(runWithTenant(handle.tenant, () => runDetached(task))).catch(
        (err: unknown) => {
          getBusinessMetrics().afterCommitFailureTotal.inc({ context: "ambient-drain" });
          request.log.error({ err }, "after-commit task rejected");
        },
      );
    }
  });

  app.addHook("onError", async (request, _reply, error) => {
    const handle = ambientTxHandles.get(request);
    if (!handle) return;
    handle.gatingReject(error);
    try {
      await handle.completion;
    } catch {
      // The rollback error is the original `error`; it is already in flight.
    }
  });
}

export const ambientTxPlugin = fp(ambientTxPluginImpl, { name: "ambient-tx" });
export default ambientTxPlugin;
