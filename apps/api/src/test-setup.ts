// Prototype A tenancy (docs/design/tenancy.md §6) — process-wide outgoing-HTTP
// guard, installed as a vitest setupFile so it covers every test file in
// apps/api. Any test that leaks an external HTTP call while an ambient
// transaction is open fails loudly instead of silently holding a connection +
// locks across a slow or failing call (which would starve the pool for every
// tenant).
//
// The API and its workspace packages make external HTTP exclusively through
// global `fetch` (Node's undici). `http`/`https.request` (and `.get`) are patched
// too so a direct or axios-based call (none today) is caught the same way. The
// guard only throws while `getAmbientTx()` is set — the narrow window of an
// ambient-route handler — and otherwise delegates to the original implementation,
// so non-ambient tests (the vast majority) are unaffected.
import http from "node:http";
import https from "node:https";

import { getAmbientTx } from "@loyaltyos/tenancy";

const GUARD_MESSAGE = "Outgoing HTTP while an ambient transaction is open";

function assertNoAmbientTx(): void {
  if (getAmbientTx()) {
    throw new Error(GUARD_MESSAGE);
  }
}

// setupFiles run before every test file, but the module body runs once per
// worker (ESM caching). The flag guards against a pathological re-import.
const mark = globalThis as typeof globalThis & { __ambientTxHttpGuardInstalled?: boolean };
if (!mark.__ambientTxHttpGuardInstalled) {
  mark.__ambientTxHttpGuardInstalled = true;

  const originalFetch = globalThis.fetch;
  const originalHttpRequest = http.request;
  const originalHttpGet = http.get;
  const originalHttpsRequest = https.request;
  const originalHttpsGet = https.get;

  globalThis.fetch = (async (...args: Parameters<typeof fetch>): Promise<Response> => {
    assertNoAmbientTx();
    return originalFetch(...args);
  }) as typeof fetch;

  http.request = ((...args: Parameters<typeof http.request>) => {
    assertNoAmbientTx();
    return originalHttpRequest(...args);
  }) as typeof http.request;

  http.get = ((...args: Parameters<typeof http.get>) => {
    assertNoAmbientTx();
    return originalHttpGet(...args);
  }) as typeof http.get;

  https.request = ((...args: Parameters<typeof https.request>) => {
    assertNoAmbientTx();
    return originalHttpsRequest(...args);
  }) as typeof https.request;

  https.get = ((...args: Parameters<typeof https.get>) => {
    assertNoAmbientTx();
    return originalHttpsGet(...args);
  }) as typeof https.get;
}
