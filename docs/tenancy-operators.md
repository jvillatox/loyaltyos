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

The intended rollout is `off` → `audit` (observe) → `enforce` (block). New
installs start at `enforce`; upgrades start at `off`.

**What is still missing before `enforce` is safe in production.** Enabling
`enforce` is gated on two conditions, both reflected in the boot error that names
exactly which one is missing:

1. **`WORKER_SWEEPS_ORG_SCOPED`** — the background sweeps (expiry, settlement,
   reminders, reconciliation) must enumerate organizations and process each inside
   its own tenant context. This landed in PR 11.
2. **`ENFORCE_BENCHMARK_PASSED`** — the RLS benchmark (PR 14) must confirm the
   per-query `set_config` overhead is acceptable (+15 % p95 AND absolute p95 <
   150 ms at 1 ms latency). Until then, `enforce` is not approved for production.

`audit` is the safe pre-`enforce` mode because it installs no database policies —
those same queries still return data while the missing-context hotspots are
measured.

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
