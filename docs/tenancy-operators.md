# Tenancy Operators Guide

LoyaltyOS isolates customer data with two layers: an application-level **program**
scope (as it always has) and a new **organization** root that is the hard
isolation boundary, enforced with PostgreSQL Row-Level Security (RLS). This guide
covers the knobs an operator needs to run and upgrade a multi-tenant install. The
full design lives in `docs/design/tenancy.md`.

## Concepts

- **Organization** — the tenant root. A self-hoster with one program is one
  organization; a multi-brand or multi-environment business maps to multiple
  `Program`s under one `Organization`.
- **User + OrganizationMembership** — identity is split from access. One person
  can administer several organizations, each with its own role
  (`SUPER_ADMIN` / `OPERATOR` / `ANALYST`) and its own set of in-scope programs.
- **Admin session scope** — the session remembers the active organization and
  program; the admin panel offers a selector only when the admin has more than one
  membership or the active organization has more than one in-scope program.

## `TENANCY_RLS` — row-level security modes

| Mode      | Behavior                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------ |
| `off`     | Default. The tenancy extension is a pass-through; no database policies are installed.                        |
| `audit`   | Observes: logs and counts every tenant-scoped query that runs without context, but installs **no** policies. |
| `enforce` | Blocks: installs `ENABLE`/`FORCE ROW LEVEL SECURITY` plus the org-isolation policy on every tenant table.    |

The intended rollout is `off` → `audit` (observe) → `enforce` (block).
`TENANCY_RLS` defaults to `off`; an operator enables `enforce` deliberately after
the backfill is complete and `audit` has been reviewed.

**Enabling `enforce` in production.** `enforce` is now production-approved: the §6
criterion was re-measured (2026-12-17) with the fan-out queue and the query
grouping (17→12) in place, and all three conditions pass — absolute p95 of
`POST /events` stays under 150 ms at 1 ms latency, total CPU per purchase is
within +15 % of `off`, and `enforce` ≈ `audit` (the RLS predicate adds no
measurable cost over the ambient transaction). Activation has four prerequisites,
each reflected in the boot or provision error that names what is missing:

1. **Provision the least-privileged role.** Run `tenancy:provision` with
   `LOYALTYOS_APP_DB_PASSWORD` set. It creates the `loyaltyos_app` role, the
   `app_*` SECURITY DEFINER resolvers, and installs the RLS policies under
   `enforce` (see `docs/design/tenancy.md` §2.3 for the manual DBA SQL on managed
   Postgres).
2. **Use two connection URLs.** Run the API as `loyaltyos_app` (`DATABASE_URL`,
   NOSUPERUSER NOBYPASSRLS) and run migrations/backfill/provision as the owner
   (`MIGRATION_DATABASE_URL`). The boot guard refuses to start under `audit` or
   `enforce` when `DATABASE_URL` connects as a superuser or `BYPASSRLS` role.
3. **Complete the backfill.** Run `tenancy:backfill` (fills `organizationId` on
   every business table) and `tenancy:backfill-users` (mirrors each `AdminUser`
   into `User` + membership) to completion. Rows with a NULL `organizationId` are
   invisible to RLS and would be silently dropped under `enforce`. This
   prerequisite is enforced automatically, not just documented — see
   "Backfill completeness is enforced" below.
4. **Pass through `audit` first.** Set `TENANCY_RLS=audit` and review its
   missing-context logs/metrics until every tenant-scoped query is scoped. `audit`
   installs no policies, so it is safe against live data while hotspots are fixed.

**Backfill completeness is enforced.** A NULL `organizationId` row is invisible to
RLS (the org-isolation predicate is NULL for a NULL column), so enabling `enforce`
over an incompletely-backfilled database would silently drop members, points and
transactions. Two checks refuse that state, and both read through the
`app_list_orphan_table_counts()` SECURITY DEFINER function — it runs as the owner
(with `REVOKE EXECUTE FROM PUBLIC` and `GRANT` only to `loyaltyos_app`) so the
least-privileged app role can count rows RLS hides:

- **At provision.** `tenancy:provision` under `enforce` counts NULL-`organizationId`
  rows in every RLS-policy table before installing any policy. If any table has
  rows, it refuses with an error naming each table and its count, and installs no
  partial policy. Run `pnpm --filter @loyaltyos/api tenancy:backfill`, then
  re-provision.
- **At boot.** The API boot guard runs the same check under `enforce`, so NULL rows
  introduced after provisioning (e.g. a partially-run backfill) also refuse the
  start with the same table + count listing.

**Activation steps.** Once the prerequisites hold:

1. Set `TENANCY_RLS=enforce` (and `TENANCY_ADMIN_AUTH=user`), keeping the two
   connection URLs.
2. Re-run `pnpm --filter @loyaltyos/api tenancy:provision` (idempotent) to install
   the RLS policies.
3. Restart the API and verify boot, admin login, and an event fan-out.

**Rolling back.** Set `TENANCY_RLS=off` (or back to `audit`) and re-run
`tenancy:provision` to drop the RLS policies; the app role and the backfilled
`organizationId` columns are inert under `off`. No data migration is needed in
either direction.

**Fan-out sizing under `enforce`.** The RLS predicate adds per-job work to the
fan-out worker, so at the default `FANOUT_WORKER_CONCURRENCY=10` the sustainable
end-to-end rate drops one step (~20 req/s) below `off` (80 vs 100 req/s). Use
`FANOUT_WORKER_CONCURRENCY=30` — or scale the worker out with replicas — to match
`off` throughput; at concurrency 30 all three modes clear the full 40→120 req/s
ladder. Measured commit→fan-out lag (p95, seconds) per arrival rate, from the §6
"Phase 3e re-measurement":

`FANOUT_WORKER_CONCURRENCY=10`:

| mode    | 40   | 60   | 80   | 100   | 120    | sustainable            |
| ------- | ---- | ---- | ---- | ----- | ------ | ---------------------- |
| off     | 0.09 | 0.09 | 0.11 | 0.25  | 90.58  | 100 req/s              |
| audit   | 0.11 | 0.10 | 0.10 | 2.97  | 84.93  | 80 req/s (soft at 100) |
| enforce | 0.11 | 0.10 | 0.10 | 13.02 | 132.20 | 80 req/s               |

`FANOUT_WORKER_CONCURRENCY=30`:

| mode    | 40   | 60   | 80   | 100  | 120  | sustainable |
| ------- | ---- | ---- | ---- | ---- | ---- | ----------- |
| off     | 0.09 | 0.09 | 0.10 | 0.10 | 0.13 | ≥120 req/s  |
| audit   | 0.11 | 0.10 | 0.11 | 0.12 | 0.20 | ≥120 req/s  |
| enforce | 0.11 | 0.10 | 0.11 | 0.15 | 0.18 | ≥120 req/s  |

**Boot guard.** With `audit`/`enforce`, the API refuses to start if `DATABASE_URL`
connects as a superuser or `BYPASSRLS` role; with `off` it only logs a warning.
See `docs/design/tenancy.md` §2.3 for the role provisioning and the manual DBA SQL
for managed Postgres.

## `TENANCY_ADMIN_AUTH` — admin auth mode and the `legacy` rollback path

| Mode     | Behavior                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------ |
| `user`   | Default. Login and role resolution read `User` + `OrganizationMembership`; org endpoints work.   |
| `legacy` | Emergency rollback. Restores the previous `AdminUser`-backed flow; the org endpoints return 404. |

`AdminUser` is retained as a reverse mirror kept in sync for a two-release
rollback window. If the identity-root flow misbehaves in a live install, set
`TENANCY_ADMIN_AUTH=legacy` and restart to fall back to the single-program
`AdminUser` behavior without a data migration.

## Backfill commands

Both scripts run under the **owner** URL (`MIGRATION_DATABASE_URL`, falling back
to `DATABASE_URL`) because a backfill `UPDATE` under the app role would be
filtered by RLS once enabled. Both are idempotent and support `--dry-run`.

```bash
# Fill the nullable organizationId on every business table from the default org
# (docs/design/tenancy.md §4 step 2). Batched, idempotent, resumable.
pnpm --filter @loyaltyos/api tenancy:backfill --dry-run
pnpm --filter @loyaltyos/api tenancy:backfill

# Mirror every AdminUser into a User + OrganizationMembership in the default org
# (docs/design/tenancy.md §4 step 2). Re-running is a no-op.
pnpm --filter @loyaltyos/api tenancy:backfill-users --dry-run
pnpm --filter @loyaltyos/api tenancy:backfill-users
```

`tenancy:backfill-users` creates the single `default` Organization and converts
each `AdminUser` (by unique email) into one `User` plus one membership with its
current role and `programIds = [its programId]`. `tenancy:backfill` fills the
denormalized `organizationId` column on the business tables.

There is also `tenancy:move-program <programId> <organizationId>` to move a
program to a new or existing organization later, updating the composite-key rows
atomically in one transaction.

## Fan-out worker sizing

Post-commit event fan-out (tier, badge, and notification writes) runs in a
BullMQ worker with its own Prisma pool, separate from the API pool. Two
variables size it:

- `FANOUT_WORKER_CONCURRENCY` — how many jobs the worker processes in parallel
  (default `10`).
- `WORKER_DB_POOL_SIZE` — the worker's Postgres pool size. Defaults to
  `FANOUT_WORKER_CONCURRENCY + 5` (`15`) so the pool always has headroom above
  the in-flight fan-outs.

Each fan-out job is one idempotent transaction. Measured throughput (5,000
members, `off` mode, API pool fixed at `connection_limit=20`, 1 ms latency):

| `FANOUT_WORKER_CONCURRENCY` | `WORKER_DB_POOL_SIZE` | Sustainable fan-out | Total Postgres connections (API 20 + worker) |
| --------------------------- | --------------------- | ------------------- | -------------------------------------------- |
| 10 (default)                | 15 (default)          | ~60 events/s        | 35                                           |
| 20                          | 25                    | ~100 events/s       | 45                                           |
| 30                          | 35                    | ≥120 events/s       | 55                                           |

Sustainable fan-out rises ~+40 events/s per +10 concurrency; per-job CPU is
~9–11 ms and roughly constant (the worker is CPU-bound, not I/O-bound). The
"total connections" column uses an API pool of 20 for the benchmark; in
production the API pool is `connection_limit` (default `num_cpus * 2 + 1`), so
add the worker pool to your API pool.

**Raising throughput.** Increase `FANOUT_WORKER_CONCURRENCY` (and
`WORKER_DB_POOL_SIZE` if you want more headroom than `concurrency + 5`). On a
small managed database, mind `max_connections`: every `+10` concurrency adds
`+10` worker connections (and `+10` more if you raise the pool in step), and
replicas multiply both pools — a small RDS/Cloud SQL instance with
`max_connections` in the low hundreds can be exhausted by `API pool × replicas +
worker pool × replicas`.

**Scaling the worker as a separate process.** Set `START_INLINE_WORKERS=false`
on the API and run the worker as its own deployment. The Helm chart already does
this (`bullmqWorker.enabled`, `replicaCount`); for Docker Compose, start a second
container of the API image with the worker entrypoint (`node
apps/api/dist/worker.js`). BullMQ distributes jobs across every worker on the
same `events.fanout` queue, so each replica adds `FANOUT_WORKER_CONCURRENCY`
in-flight jobs and `WORKER_DB_POOL_SIZE` Postgres connections to the total. Size
`max_connections` for `connection_limit × API replicas + WORKER_DB_POOL_SIZE ×
worker replicas`.

## Upgrading from v1.9.3

1. **The upgrade is automatic.** The `admin_session_user_scope` migration
   idempotently backfills the `default` organization, one `User` + membership per
   `AdminUser`, binds every `Program` to the default org, and remaps existing
   sessions by email. Passwords and pre-existing sessions are preserved, so no
   manual step is required and `tenancy:backfill-users` remains optional.
2. **No action required yet.** `TENANCY_RLS` defaults to `off`, and the provision
   script no-ops when `LOYALTYOS_APP_DB_PASSWORD` is unset, so existing
   single-role deployments keep working unchanged.
3. **The admin panel selector is additive.** It only appears for multi-org /
   multi-program admins; a single-program install sees no change. No configuration
   is required.
4. **Rollback is a config change.** To restore the previous `AdminUser`-backed
   flow, set `TENANCY_ADMIN_AUTH=legacy`. To disable RLS entirely, keep
   `TENANCY_RLS=off` (the added columns do not break 1.9.x).
