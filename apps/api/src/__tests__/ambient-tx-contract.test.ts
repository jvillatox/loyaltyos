import type { Prisma } from "@loyaltyos/db";
import { getAmbientTx, runDetached, runWithAmbientTx } from "@loyaltyos/tenancy";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../app.js";
import { AMBIENT_ROUTES } from "../plugins/ambient-tx.js";

// Prototype A tenancy (docs/design/tenancy.md §6) — two contracts:
//
// 1. Route mode: every route is either "ambient" (opt-in, DB-only, no external
//    HTTP, and every caught DB error routed through a savepoint) or "batch"
//    (per-query set_config). The opt-in set lives in `AMBIENT_ROUTES`; adding a
//    route to it is a deliberate, reviewed change, and this test pins the set
//    against the real Fastify route catalog so an entry cannot silently rot.
// 2. Outgoing-HTTP guard: an ambient transaction must never be held open across
//    an external HTTP call (a slow or failing call would starve the pool for
//    every tenant). The guard below is what the ambient-route suite installs so
//    any such leak fails loudly rather than silently holding a connection.

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

const catalog = (): string[] => app.routeCatalog.map((r) => `${r.method} ${r.url}`);

describe("ambient route contract", () => {
  // Routes that must stay batch-per-query, each with the reason it is excluded
  // from the ambient set: external I/O (Redis locks) or a caught DB error
  // (P2002 idempotency) outside a savepoint — either would hold a connection +
  // locks across non-DB work, or abort the ambient transaction.
  const BATCH_ONLY: Array<{ method: string; url: string; reason: string }> = [
    { method: "POST", url: "/api/v1/giftcards/validate", reason: "Redis lock" },
    { method: "POST", url: "/api/v1/giftcards/redeem", reason: "Redis lock" },
    { method: "POST", url: "/api/v1/members/:id/adjust", reason: "P2002 outside savepoint" },
  ];

  it("every ambient route resolves to a real registered route", () => {
    const registered = new Set(catalog());
    for (const route of AMBIENT_ROUTES) {
      expect(
        registered.has(`${route.method} ${route.url}`),
        `${route.method} ${route.url} is not a registered route`,
      ).toBe(true);
    }
  });

  it("the ambient set has no duplicate method+url entries", () => {
    const keys = AMBIENT_ROUTES.map((r) => `${r.method} ${r.url}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("external-I/O and non-savepoint routes stay batch-per-query", () => {
    const ambient = new Set(AMBIENT_ROUTES.map((r) => `${r.method} ${r.url}`));
    for (const route of BATCH_ONLY) {
      expect(
        ambient.has(`${route.method} ${route.url}`),
        `${route.method} ${route.url} (${route.reason}) must not be ambient`,
      ).toBe(false);
    }
  });
});

describe("outgoing-HTTP guard", () => {
  const originalFetch = globalThis.fetch;

  // Throws if any outgoing HTTP is attempted while an ambient transaction is
  // open. The ambient-route suite installs this so a route that leaks an
  // external call under an open transaction fails loudly.
  const installGuard = (): (() => void) => {
    globalThis.fetch = (async (..._args: unknown[]) => {
      if (getAmbientTx()) {
        throw new Error("Outgoing HTTP while an ambient transaction is open");
      }
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = originalFetch;
    };
  };

  it("rejects an external call made inside an ambient transaction", async () => {
    const restore = installGuard();
    try {
      const tx = {} as Prisma.TransactionClient;
      await expect(
        runWithAmbientTx(tx, [], async () => {
          await fetch("https://example.com");
        }),
      ).rejects.toThrow(/ambient transaction/);
    } finally {
      restore();
    }
  });

  it("lets a detached call through (no ambient transaction in scope)", async () => {
    const restore = installGuard();
    try {
      const tx = {} as Prisma.TransactionClient;
      await expect(
        runWithAmbientTx(tx, [], async () => {
          await runDetached(async () => {
            await fetch("https://example.com");
          });
        }),
      ).resolves.toBeUndefined();
    } finally {
      restore();
    }
  });
});
