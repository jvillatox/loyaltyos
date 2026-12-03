# Prisma upgrade spike (5.22 → 7.x) — Technical report

> Status: **Research only.** No code merged; this document is the evidence base for
> PR 13 (`Actualización de Prisma`). All claims below are backed by a local
> reproduction against PostgreSQL 15, not by memory of the changelog.

## TL;DR / recommendation

**Upgrade to Prisma `7.10.1` in PR 13, as planned — but pin `7.10.1` exactly, do
not use the `latest` dist-tag** (which now resolves to the Prisma 8 release
candidate). Do not go to Prisma 8. The upgrade is latency-neutral on the hot path,
the two unknowns that blocked the tenancy enforcement mechanism (nested savepoints,
`AsyncLocalStorage` across the driver adapter) are both resolved with evidence, and
the no-upgrade alternative (hand-rolled `SAVEPOINT`) is strictly worse.

The full `POST /events` p95 benchmark **on Prisma 7** is deferred to PR 14: it
requires the complete 101-file client swap, which is PR 13's job. This spike
measures the mechanism-level delta instead (§5) and shows the version swap itself
is neutral at the budget's 1 ms network-latency condition.

---

## 1. Current stable version and breaking changes (vs 5.22)

### 1.1 What is installed vs. what is current

|                                      | Version                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------ |
| Installed (`apps/api`, via lockfile) | **`5.22.0`** (`prisma` + `@prisma/client`, `^5.15.0` resolves to 5.22.0) |
| Latest **stable**                    | **`7.10.1`**                                                             |
| `latest` dist-tag                    | **`8.0.0-rc.39`** — Prisma 8 is still a release candidate, not GA        |
| Prisma 8 GA                          | not shipped (RC as of 2026-11-26)                                        |

**Consequence:** `pnpm add prisma@latest` would silently pull the Prisma 8 RC. The
upgrade must pin `7.10.1` (or `7.x`) explicitly.

### 1.2 Breaking changes 5.22 → 7.x

**v6** (guide: [Upgrade to Prisma ORM 6](https://www.prisma.io/docs/guides/upgrade-prisma-orm/v6)):

- Node ≥ 20.9 / ≥ 22.11; TypeScript ≥ 5.1.
- `NotFoundError` removed — `findUniqueOrThrow`/`findFirstOrThrow` now throw
  `PrismaClientKnownRequestError` (code `P2025`).
- `Bytes` fields now return `Uint8Array` instead of `Buffer`.
- Postgres implicit m-n relation tables: `UNIQUE INDEX` → `PRIMARY KEY` (one
  migration on upgrade).
- `fullTextSearch` split to `fullTextSearchPostgres` for Postgres.

**v7** (guide: [Upgrade to Prisma ORM 7](https://www.prisma.io/docs/guides/upgrade-prisma-orm/v7)):

- Generator `prisma-client-js` → **`prisma-client`**, with a **required `output`
  path** (client is no longer generated into `node_modules`).
- **Driver adapters are mandatory** — Postgres uses `@prisma/adapter-pg` and
  `new PrismaClient({ adapter: new PrismaPg(...) })`.
- `datasource.url` / `directUrl` / `shadowDatabaseUrl` move to **`prisma.config.ts`**;
  the schema `datasource` block keeps only `provider`.
- Client no longer auto-loads `.env`; the Rust query-engine env vars
  (`PRISMA_QUERY_ENGINE_*`) are gone; the query compiler is Rust-free and runs in JS.
- Node ≥ 20.19 (recommended 22).

### 1.3 What would break in this repo (verified by inspection)

| Area                                       | Impact                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Imports (101 files)**                    | Every `import { PrismaClient, Prisma } from "@prisma/client"` must point at the generated client (`src/generated/prisma/client`). Mechanical but broad: `apps/api/src/**`, `packages/core/src/{repository,expiry}.ts`, `prisma/seed.ts`, and the CLI scripts.                                                                                                                                       |
| **Schema generator**                       | `apps/api/prisma/schema.prisma` line 1: `provider = "prisma-client-js"` + `binaryTargets` → `provider = "prisma-client"`, `output`, and drop `binaryTargets` (no query-engine binary to target).                                                                                                                                                                                                    |
| **Client instantiation**                   | `apps/api/src/db.ts` → `new PrismaClient({ adapter: new PrismaPg({ connectionString }) })`.                                                                                                                                                                                                                                                                                                         |
| **Prisma CLI config**                      | Migrations/`db push`/`generate` need a `prisma.config.ts` (datasource URL leaves the schema).                                                                                                                                                                                                                                                                                                       |
| **`Prisma.dmmf`**                          | Used once, in `apps/api/src/__tests__/tenancy-rls-policies.test.ts` (`Prisma.dmmf.datamodel.models`). Must confirm the generated client still exposes `dmmf` (or switch to the schema's `runtimeDataModel`).                                                                                                                                                                                        |
| **`Prisma.sql` / `raw` / `Sql`** (26 uses) | Still exported by the generated client; the tenancy extension's `set_config` (`Prisma.sql`) keeps working.                                                                                                                                                                                                                                                                                          |
| **Lucia adapter**                          | `@lucia-auth/adapter-prisma@4.0.1` is loosely typed (`BasicPrismaModel = { fields; findUnique; findMany }`). The Prisma 7 model delegate still exposes `fields`/`findUnique`/`findMany` (verified in the generated client), so it is runtime-compatible; the peer-dependency range on `@prisma/client` must be bumped/relaxed.                                                                      |
| **build.mjs**                              | The generated client is inlined into the bundle, but it `import * as runtime from "@prisma/client/runtime/client"`, so `@prisma/client` must remain external — the existing `externalizeThirdParty` plugin already externalizes it. Needs one re-validation run.                                                                                                                                    |
| **`NotFoundError`, `Bytes`**               | No impact: the repo's `*NotFoundError`s are domain errors from `@loyaltyos/*`, and the schema has no `Bytes`/`VarBit` column.                                                                                                                                                                                                                                                                       |
| **Tenancy extension**                      | `packages/tenancy/src/extension.ts` wraps `client.$transaction` and issues `set_config` once at the ambient transaction start. On 7.x this is unchanged for the outer transaction; the new nested `tx.$transaction` (savepoint) is a method on the _transaction client_, so it is not intercepted — which is exactly what prototype A wants (one `set_config`, inherited by nested savepoints, §3). |

---

## 2. Nested `$transaction` → real `SAVEPOINT` (verified against Postgres)

**Method.** A minimal `prisma@7.10.1` + `@prisma/adapter-pg` project against a
scratch database with `ALTER DATABASE … SET log_statement = 'all'`. An outer
interactive `$transaction` runs a nested `tx.$transaction(...)`; the Postgres
server log is read from the container.

**Result.** The nested transaction emits real savepoints on the wire:

```
statement: BEGIN
statement: SAVEPOINT prisma_sp_0
statement: RELEASE SAVEPOINT prisma_sp_0
statement: COMMIT
```

and, when the inner block throws and is caught by the caller:

```
statement: BEGIN
statement: SAVEPOINT prisma_sp_0
statement: ROLLBACK TO SAVEPOINT prisma_sp_0
statement: RELEASE SAVEPOINT prisma_sp_0
statement: COMMIT
```

The inner write is rolled back while the outer transaction continues and commits —
the exact `P2002` idempotency semantics the ledger needs.

**Since which version:** `7.5.0` (2026-03-11, "nested transaction savepoints",
[release notes](https://github.com/prisma/orm/releases/tag/7.5.0)); verified working
in `7.10.1`. On `5.22.0`, `tx.$transaction` is `undefined` (the interactive
transaction client's deny-list), confirmed at runtime.

---

## 3. Tenant context (`AsyncLocalStorage` + `set_config`) survives on 7.x

**Method.** Same scratch project, replicating the shipped tenancy extension shape
(an `AsyncLocalStorage` store read inside `$allOperations`), plus a `pg.Pool`
probe to test the adapter boundary.

| Test                                                                                                                                                               | Result                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AsyncLocalStorage` value visible inside the `$allOperations` query interceptor                                                                                    | **PASS** — the shipped extension mechanism works unchanged on 7.x.                                                                                                                                                     |
| `set_config('app.organization_id', …, true)` issued via `tx.$executeRaw` is visible to later queries **and to a nested `tx.$transaction`** in the same transaction | **PASS** — `current_setting` returns the value in both the outer and the savepoint-nested block, i.e. the driver adapter pins the interactive transaction to one connection and the GUC propagates through savepoints. |
| `set_config(…, true)` is transaction-local (does not leak to a fresh connection)                                                                                   | **PASS** — a new connection sees an empty value; the pool stays safe.                                                                                                                                                  |
| `AsyncLocalStorage` survives **across the driver-adapter boundary** (`pool.query` sees the store)                                                                  | **PRESERVED** — this reopens prototype B (adapter-injected context), which had broken on 5.22.                                                                                                                         |

Net: both the shipped mechanism and prototype A (`set_config` once per ambient
transaction) are confirmed to work on Prisma 7, and the ALS-across-adapter concern
that the design doc flagged as undocumented is now resolved positively.

---

## 4. No-upgrade alternative: manual `SAVEPOINT` on 5.22

**Method.** On the repo's installed `5.22.0`, an interactive transaction emits
`SAVEPOINT`/`ROLLBACK TO SAVEPOINT`/`RELEASE SAVEPOINT` via `tx.$executeRawUnsafe`,
mapping a caught `P2002` to `ROLLBACK TO SAVEPOINT`.

**Result.** Works (inner write rolled back; outer committed; `P2002` correctly maps
to a rollback-to-savepoint). But it is strictly worse than the native API:

- `tx.$transaction` is `undefined` on 5.22, so the ledger must receive the ambient
  `tx` and **drop its own `$transaction` wrapper** — an invasive signature change
  through the points engine.
- Each atomic block becomes three hand-rolled statements with a manual
  error→`ROLLBACK TO` mapping; forgetting `RELEASE` leaks savepoints, and the
  `P2002` catch is easy to get wrong.
- It has **no performance advantage** over Prisma 7.5's native savepoints (same SQL,
  same round-trips) — it is the same mechanism, reimplemented by hand and more
  error-prone.

This is the fallback if the upgrade were blocked for some other reason, not a
preferred path.

---

## 5. Benchmark: version delta (5.22 vs 7.10.1)

**Method.** A closed-loop microbenchmark of the three operations that dominate
`POST /events`, run against the same scratch database both locally and through a
TCP proxy adding **1 ms one-way latency** (the budget condition in `tenancy.md`
§6). n = 200 (bare/batch) and 100 (savepoint) iterations; p95 reported.

| Operation                                | 5.22 local p95 | 7.10.1 local p95 | 5.22 @1 ms p95 | 7.10.1 @1 ms p95 |
| ---------------------------------------- | -------------- | ---------------- | -------------- | ---------------- |
| bare query (`SELECT 1`)                  | 0.32 ms        | 0.42 ms (+31 %)  | 4.62 ms        | 4.26 ms (−8 %)   |
| batch wrapper (`set_config`+query)       | 1.03 ms        | 1.32 ms (+28 %)  | 14.80 ms       | 14.79 ms (~0 %)  |
| savepoint transaction (manual vs native) | 2.20 ms        | 3.53 ms (+60 %)  | 23.68 ms       | 23.45 ms (~0 %)  |

**Reading.** At sub-millisecond (colocated) latency, 7.10.1 is ~30–60 % slower on
per-operation client CPU — the Rust-free compiler trades a bit of JS CPU for the
removed engine binary/FFI. At **1 ms network latency the delta disappears**:
`bare` is 8 % faster, and the `batch` and `savepoint` operations are **within
noise (±0 %)**. Round-trips dominate, and both versions emit the same round-trip
count for the same operation.

**Conclusion for `POST /events`.** The version swap itself is latency-neutral at
the budget's 1 ms condition. The batch-per-query mechanism (the shipped
`enforce` path, +74–128 % in §6) costs the same on both versions because it is the
same `BEGIN`+`set_config`+query+`COMMIT` round-trip per loose query. The real win
is **prototype A** — one ambient transaction + one `set_config` per _request_ plus
native savepoints for the ledger — which removes the per-query wrapper. That
mechanism is now unblocked (§2, §3), and its `POST /events` p95 is measured in PR 14.

---

## 6. Recommendation

**Upgrade in PR 13 to `7.10.1` (pinned), not now, not never, and not to Prisma 8.**

- **Why upgrade (and why now):** it is the only path to prototype A, the mechanism
  that removes the per-query `set_config` wrapper without sacrificing the RLS
  database backstop. Both unknowns that previously blocked it are now resolved with
  evidence: nested `tx.$transaction` emits real savepoints (§2), and
  `AsyncLocalStorage` + `set_config` survive the driver adapter and nested
  transactions (§3). The no-upgrade manual-`SAVEPOINT` alternative is invasive and
  strictly worse (§4).
- **Why not earlier / why not `latest`:** the migration is a major mechanical change
  (101 imports, generator switch, adapter, `prisma.config.ts`, build re-validation,
  Lucia adapter peer bump). It belongs in a dedicated PR (13), gated by the full
  suite, not folded into feature work. Do **not** use `latest`: it resolves to the
  Prisma 8 RC.
- **Risks to carry into PR 13:** (1) pin `7.10.1`; (2) verify the Lucia adapter
  peer range and `Prisma.dmmf` in `tenancy-rls-policies.test.ts`; (3) re-validate
  `build.mjs` so the generated client inlines while `@prisma/client/runtime/client`
  stays external; (4) accept the ~30 % sub-ms client-CPU regression as immaterial
  at the 1 ms budget condition; (5) the full `POST /events`-on-7 p95 lands in PR 14
  (requires the swap + the benchmark harness).

---

## Appendix — reproduction

```
# Scratch dirs used (not committed to the repo)
/tmp/prisma-spike        # prisma@7.10.1 + @prisma/adapter-pg  (Q2, Q3, Q5-7x)
/tmp/prisma-spike-522    # prisma@5.22.0                       (Q4, Q5-5.22)
/tmp/latency-proxy.mjs   # 1 ms one-way TCP proxy on :5434

# SAVEPOINT evidence
ALTER DATABASE prisma_spike SET log_statement = 'all';
# → docker logs loyaltyos-postgres-1 | grep -iE 'SAVEPOINT|RELEASE|ROLLBACK'

# ALS + set_config evidence (nested tx + adapter boundary)
DATABASE_URL=postgresql://…/prisma_spike npx tsx src/q3-als.ts
DATABASE_URL=postgresql://…/prisma_spike npx tsx src/q3b-adapter-als.ts
```
