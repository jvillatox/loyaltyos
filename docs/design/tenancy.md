# Multi-tenant foundation (tenancy) — Design

> Status: **Design only**. No code has been written yet. This document is the
> review artifact for M1 (tenancy) of the Cloud plan and is scoped strictly to
> the open-source core. It must behave identically in a single-program
> self-hosted install: no partners, funding, or commercial Cloud data belong in
> this repository or in this design.

## Summary

LoyaltyOS currently isolates data with a single column, `programId`, derived from
the authenticated credential (`admin`/`member`/PAT/member-token/API key). M1
introduces an explicit tenant root — **`Organization`** — and makes it the hard
database isolation boundary with **PostgreSQL Row-Level Security (RLS)**.
`Program` stays the application-level scope, exactly as today.

Two decisions shape everything:

1. **No `Tenant` entity in the core.** The Cloud plan inserts a `Tenant` between
   `Organization` and `Program` as a "billable service account / isolation key".
   That is a commercial, Cloud-only concern (billing, sandbox-vs-live
   provisioning). In the open-source core the organization _is_ the isolation
   boundary; a self-hoster with one program is one organization. A multi-brand or
   multi-environment business maps naturally to multiple `Program`s under one
   `Organization`. Cloud may add its own `tenant`/`cloud_*` tables later without
   touching the core's isolation column.
2. **`organizationId` is the RLS column**, denormalized onto every business table
   (the same pattern `programId` already follows) and kept consistent by a
   composite foreign key `(programId, organizationId) → Program`. `programId`
   remains for defense-in-depth and for per-member/program scope.

Roles stay `SUPER_ADMIN` / `OPERATOR` / `ANALYST`. Renaming them to
`BUSINESS_OWNER`/`BUSINESS_MANAGER`/`BUSINESS_ANALYST` is cosmetic churn for
self-hosters and is left to Cloud; the `@loyaltyos/permissions` map and the
admin UI are untouched by the naming.

The security posture is explicit rather than implicit:

- **Two DB URLs.** `DATABASE_URL` (role `loyaltyos_app`, `NOSUPERUSER
NOBYPASSRLS`) for the API and workers; `MIGRATION_DATABASE_URL` (owner) for
  migrations and scripts. A boot guard refuses to start on a superuser/BYPASSRLS
  connection under `audit`/`enforce`.
- **Fail visible.** A query with no tenant context throws `TenantContextMissing`
  in `enforce` mode (logs + counts in `audit`), except the listed global tables.
- **Pre-context resolution.** Entry points that only know a `programId` (member
  login, magic link, widget, `/auth/*`) resolve the organization through a
  scoped `SECURITY DEFINER` function, never by reading `Program` without context.

The migration is **expand → backfill → contract**: additive and reversible at
every step, with a single default `Organization` for existing installs and
`AdminUser` evolving to `User` + `OrganizationMembership`.

MFA (TOTP) is **out of scope for M1**; it ships with the Cloud platform roles.

---

## 1. Model

### 1.1 `Organization` → `Program`

```prisma
model Organization {
  id          String   @id @default(cuid())
  name        String
  status      OrgStatus @default(ACTIVE)
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt

  programs    Program[]
  memberships OrganizationMembership[]
}

enum OrgStatus {
  ACTIVE
  SUSPENDED
  CLOSED
}
```

`Organization` is deliberately minimal. `type` (`BUSINESS`/`PARTNER`/`PLATFORM`),
`legalName`, `country`, `locale`, `timezone`, `slug`, billing and contract fields
are commercial and belong to Cloud; adding them here would pollute the MIT core.

`Program` gains one column plus an FK-target unique:

```prisma
model Program {
  // … existing fields unchanged …
  organizationId String
  organization   Organization @relation(fields: [organizationId], references: [id], onDelete: Restrict)

  @@index([organizationId])
  @@unique([id, organizationId]) // FK target for the composite child FKs (§2.6)
}
```

### 1.2 `User` + `OrganizationMembership` replace `AdminUser`

`AdminUser` today is `programId`-scoped with a **globally unique** `email`. A
person who administers two programs is currently two `AdminUser` rows with two
emails. The new model splits identity from access:

```prisma
enum UserStatus {
  ACTIVE
  DISABLED
}

model User {
  id           String     @id @default(cuid())
  email        String     @unique
  passwordHash String?
  name         String
  status       UserStatus @default(ACTIVE)
  locale       String     @default("es-MX")
  lastLoginAt  DateTime?
  createdAt    DateTime   @default(now())
  updatedAt    DateTime   @updatedAt

  memberships            OrganizationMembership[]
  adminSessions          AdminSession[]
  personalAccessTokens   PersonalAccessToken[]
  giftCardBatches        GiftCardBatch[]
  auditLogs              AuditLog[]
}

enum MembershipStatus {
  INVITED
  ACTIVE
  DISABLED
}

model OrganizationMembership {
  id             String           @id @default(cuid())
  userId         String
  organizationId String
  role           AdminRole        @default(OPERATOR)   // SUPER_ADMIN | OPERATOR | ANALYST
  programIds     String[]         @default([])         // optional scope; empty = whole org
  status         MembershipStatus @default(ACTIVE)
  invitedById    String?
  createdAt      DateTime         @default(now())
  updatedAt      DateTime         @updatedAt

  user         User         @relation(fields: [userId], references: [id], onDelete: Cascade)
  organization Organization @relation(fields: [organizationId], references: [id], onDelete: Cascade)

  @@unique([userId, organizationId])
  @@index([organizationId, status])
}
```

The **role** moves from `User` to the membership: the same person can be
`SUPER_ADMIN` in organization A and `ANALYST` in organization B. The effective
role of a request is the role of the user's **active** membership in the
request's organization.

There is no `mfaSecretEnc` column here: MFA (TOTP) is out of scope for M1 and
arrives with the Cloud platform roles.

### 1.3 Relationship to the existing auth surface

| Existing concept                  | Today (v1.9.2)                                                                                                                                                      | After M1                                                                                                                                                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin session                     | `AdminSession.userId → AdminUser`; role from `AdminUser.role`                                                                                                       | `AdminSession.userId → User`; session carries `activeMembershipId` (or `activeOrganizationId`) so a multi-org user's org choice survives the cookie                                                                                                                               |
| Personal access token (`lopat_…`) | `PersonalAccessToken.adminUserId → AdminUser`; already hashed (`tokenHash` + `prefix`); `role` stamped on the token; effective role = `min(token.role, owner.role)` | `PersonalAccessToken.membershipId → OrganizationMembership` (implies `userId` + `organizationId` + `role`); effective role = `min(token.role, membership.role)`; `adminUserId` retained nullable (`ON DELETE SET NULL`) as a `legacy`-mode bridge, removed in a later contract PR |
| API key (`X-API-Key`)             | `ApiKey.programId` + `scope` (`SERVER`/`CLIENT`); `keyHash` + `prefix` (PR 9, no plaintext); managed per active `programId` (#97)                                   | `ApiKey.organizationId` + `keyHash` + `prefix` (hashed; see §7) — **`organizationId` still pending**: lands in a later PR, before the Cloud console (#97 manages by `programId` only)                                                                                             |
| Member session token (`lomem_…`)  | `MemberSessionToken.memberId` + `programId`, hashed                                                                                                                 | unchanged shape; org is derived `member.program.organizationId`                                                                                                                                                                                                                   |
| Member session / magic link       | `Session.userId → Member`, `MagicLinkToken.memberId`                                                                                                                | unchanged; member identity stays a separate domain (never mixed with `User`)                                                                                                                                                                                                      |
| `AuditLog`                        | `programId`, `adminUserId → AdminUser`, `actorType`/`actorId`                                                                                                       | `organizationId` added; `adminUserId → User`; `actorType`/`actorId` unchanged (already generic)                                                                                                                                                                                   |
| RBAC                              | `can(role, permission)` over `AdminUser.role`                                                                                                                       | same `@loyaltyos/permissions` map and `can()`, but `role` comes from the active membership                                                                                                                                                                                        |

Nothing in the **member** domain (`Member`, `Session`, `MemberSessionToken`,
`MagicLinkToken`, portal/widget) changes shape; those already resolve to a
`programId`, which now implies an `organizationId`.

---

## 2. Database isolation (Postgres RLS)

### 2.1 The isolation column

`organizationId`, denormalized onto every business table, is the RLS column.
Rationale:

- **Organization is the tenant boundary.** Cloud may put many programs under one
  organization; cross-program reads within an org are legitimate, cross-org reads
  never are. `programId` is too fine a boundary and would break in-org analytics.
- **Consistent with the existing pattern.** `programId` is already denormalized
  onto ~30 tables; denormalizing `organizationId` the same way keeps every policy
  a trivial, indexable predicate instead of a subquery through `Program` (which
  would be slow and would still need a join chain for the ~11 child tables that
  lack `programId`).
- **`programId` remains for defense-in-depth.** The app keeps filtering by
  `request.programId`; RLS is the outer hard boundary, `programId` the inner one.
  A self-hosted multi-program install keeps its existing program isolation even
  though all its programs share one organization.
- **The two columns cannot diverge** — every `programId` table carries a
  composite FK `(programId, organizationId) → Program(id, organizationId)`
  (§2.6), so a row's `organizationId` is always its program's `organizationId`.

### 2.2 Setting context without per-query interactive transactions

The context is a transaction-local Postgres GUC:

```sql
SELECT set_config('app.organization_id', $1, /* is_local */ true);
```

`is_local = true` makes it equivalent to `SET LOCAL`: it lives only for the
current transaction and is discarded at commit/rollback. That is what makes it
safe with a connection pool — a pooled connection never leaks one tenant's
context into the next request.

**We do not open an interactive transaction per query.** That would collide with
the ledger's `$transaction(… SELECT … FOR UPDATE …)` blocks (Prisma does not nest
interactive transactions) and would add a round-trip per query. Instead the
context is applied in three shapes, all through one `withTenantContext` helper:

1. **Inside an existing `$transaction`:** the extension wraps
   `prisma.$transaction` so its first statement is `set_config(…, true)`; every
   statement in the block inherits the GUC. One `set_config` per transaction, and
   `FOR UPDATE` inside it is unaffected.
2. **A loose query outside any transaction:** wrapped as a batch —
   `prisma.$transaction([$executeRaw set_config, query])` — so the query runs in
   its own transaction with context.
3. **`$queryRaw` / `$executeRaw`:** `$allModels` does not intercept raw queries,
   so the same helper wraps them explicitly; raw SQL carries context exactly like
   model queries.

Implementation shape (in the new `packages/tenancy`):

```ts
// AsyncLocalStorage carries the current tenant through the request/job.
export interface TenantContext {
  organizationId: string;
  programId?: string;
}

const GLOBAL_MODELS = new Set([
  /* the §3.2 tables */
]);

const prisma = basePrisma.$extends({
  query: {
    $allModels: {
      async $allOperations({ model, args, query }) {
        const ctx = tenantStorage.getStore();
        if (!ctx) {
          if (GLOBAL_MODELS.has(model)) return query(args);
          if (rlpMode === "enforce") throw new TenantContextMissing(model);
          auditNoContext(model); // audit: log + metric only — no DB policies, so data still flows
        }
        return withTenantContext(ctx, () => query(args));
      },
    },
    async $transaction(args) {
      // wrap: issue set_config once at the start of the transaction
      // so all statements inside inherit the GUC.
    },
  },
});
```

The Fastify `preHandler` derives the context from the authenticated credential
and runs the handler inside `tenantStorage.run(ctx, …)`.

**Fail visible.** Under `TENANCY_RLS=enforce`, a query with no context on a
non-global model throws `TenantContextMissing` at the application layer — the DB
would silently return zero rows under RLS, so the extension turns a silent empty
result into a loud bug. Under `audit`, the extension logs the operation and
increments a counter so missing-context hotspots are measured before flipping to
`enforce`; `audit` installs **no** database policies (see §4 step 3), so those
same queries still return data. Global tables (§3.2) are exempt.

### 2.3 Database roles and two connection URLs

Docker Compose and Helm create `POSTGRES_USER` as a superuser, which bypasses RLS
even under `FORCE ROW LEVEL SECURITY`. The runtime must never connect as a
superuser.

| URL                      | Role            | Attributes                                                                                  | Used by                                   |
| ------------------------ | --------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `DATABASE_URL`           | `loyaltyos_app` | `NOSUPERUSER NOBYPASSRLS`; `SELECT/INSERT/UPDATE/DELETE` on business tables; `USAGE` on seq | the API runtime and BullMQ workers        |
| `MIGRATION_DATABASE_URL` | `owner`         | owns tables, full DDL; needs `CREATEROLE` to run provisioning                               | `prisma migrate deploy`, backfill/scripts |

A migration/script provisions the app role and its grants (idempotent), and
`docker-compose.yml`, the Helm values and `.env.example` are updated to wire both
URLs.

**No `BYPASSRLS` runtime role.** Creating a `BYPASSRLS` role requires superuser,
which the managed-Postgres owner (RDS, Cloud SQL, Azure) does not have — so
provisioning would fail exactly where Cloud runs. Instead, a `SECURITY DEFINER`
function owned by the migration owner replaces the old `loyaltyos_platform` role
for the one privileged listing worker sweeps need:

```sql
CREATE OR REPLACE FUNCTION public.app_list_organization_ids()
RETURNS SETOF text
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY SELECT id FROM public."Organization" ORDER BY id;
END
$$;

GRANT EXECUTE ON FUNCTION public.app_list_organization_ids() TO loyaltyos_app;
```

It runs as its owner (which owns the tables) and returns **only** organization
ids.

**Provisioning requires `CREATEROLE`.** The provisioning script issues
`CREATE ROLE`, so the `MIGRATION_DATABASE_URL` owner must have `CREATEROLE` (a
plain DB owner does). On managed Postgres the provisioned admin may not; in that
case a DBA runs the equivalent SQL once by hand and `LOYALTYOS_APP_DB_PASSWORD`
is left unset so provisioning skips:

```sql
CREATE ROLE loyaltyos_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '<password>';
GRANT USAGE ON SCHEMA public TO loyaltyos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO loyaltyos_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO loyaltyos_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO loyaltyos_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO loyaltyos_app;
```

`ALTER TABLE … FORCE ROW LEVEL SECURITY` is applied to every tenant table so that
even the table owner is subject to the policy (only superusers are exempt). The
`app.organization_id` GUC is a plain text GUC, so it is not itself a security
control against a compromised DB role — it is a guardrail for correct application
code. That is why `BYPASSRLS` is confined to the owner role and the
boot guard below.

**Boot guard.** With `TENANCY_RLS=audit|enforce`, the API refuses to start if the
connection's `current_user` is a superuser or has `BYPASSRLS`:

```sql
SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user;
```

If either is true the API logs a clear message ("refusing to start:
`DATABASE_URL` connects as a superuser/BYPASSRLS role; use `loyaltyos_app`") and
exits non-zero. A test asserts the guard.

### 2.4 Connection pool, workers, scripts, migrations

- **Connection pool:** safe — `set_config(…, true)` is transaction-local. No
  per-tenant pooling or connection pinning is required.
- **BullMQ workers / sweeps (no request):** expiry, reminders, settlement,
  reconciliation, token cleanup. Each sweep runs in two phases: (1) list
  organizations via `app_list_organization_ids()` — the owner's `SECURITY DEFINER`
  function, the **only** privileged listing; (2) for each organization, run the
  per-org work inside `tenantStorage.run(ctx)` under the **app role**. No
  `BYPASSRLS` runtime role exists, and the function returns only ids.
- **Scripts** (`admin:create`, `admin:token:*`, `coalition:reencrypt`,
  `tenancy:backfill`, `tenancy:move-program`): administrative, cross-tenant →
  run under the owner role, not the app role.
- **Migrations:** run under the owner role. With `FORCE RLS` and no context, a
  backfill `UPDATE` under the app role would match zero rows.

### 2.5 Resolving program → organization before context

Several entry points run before a session or credential has established tenant
context: member login, magic-link validation, widget calls carrying only
`X-Program-Id`, and the `/auth/*` routes. They know a `programId` and must derive
`organizationId` to establish context — but `Program` is RLS-scoped, so reading
it with no context returns zero rows (or throws).

The answer is a narrowly-scoped `SECURITY DEFINER` function owned by the owner
role, returning **only** the `organizationId`:

```sql
CREATE FUNCTION app_org_for_program(p_program_id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$ SELECT "organizationId" FROM "Program" WHERE id = p_program_id $$;
```

Because it is `SECURITY DEFINER` (runs as its owner, which has `BYPASSRLS`), it
can read `Program` without context; because it returns only the `organizationId`,
it leaks nothing else. An optional short-TTL application cache in front of it
removes the round-trip on hot paths.

Entry points that use it (each documented and tested):

| Entry point                              | Input                      | How it resolves the organization                                                      |
| ---------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------- |
| Member login (`POST /auth/member/login`) | `programId` + credentials  | `app_org_for_program(programId)` → context                                            |
| Magic link (`MagicLinkToken`)            | opaque token               | token lookup is global (§3.2); then `app_org_for_program(member.programId)` → context |
| Widget (`X-Program-Id`)                  | `programId` header         | `app_org_for_program(programId)` → context                                            |
| Other `/auth/*` routes                   | `programId` in header/body | `app_org_for_program(programId)` → context                                            |

### 2.6 Consistency: composite foreign key

Every table that has `programId` also gets `organizationId`, and the two are kept
in lock-step by a composite foreign key referencing `Program(id, organizationId)`:

```prisma
model Program {
  id             String   @id @default(cuid())
  organizationId String
  // …
  @@unique([id, organizationId]) // FK target
}

model PointTransaction {
  programId      String
  organizationId String
  program        Program @relation(fields: [programId, organizationId], references: [id, organizationId], onDelete: Restrict)
  // …
}
```

This makes it structurally impossible for a row's `organizationId` to diverge
from its `Program.organizationId`. The `@@unique([id, organizationId])` on
`Program` is required by Postgres as the FK target (technically redundant with
the primary key, but harmless).

The same pattern extends to **business-table references** — a child row may only
reference a parent in the same organization. Every reference between §3.1 tables
(`PointTransaction.accountId → PointAccount`, `MemberTier.tierId → Tier`,
`CampaignApplication.variantId → CampaignVariant`, `CouponRedemption.memberId →
Member`, `RewardRedemption.memberId → Member`, `CoalitionAccount.memberId →
Member`, `CoalitionTransaction.accountId → CoalitionAccount`,
`GiftCardBatch.termsTemplateId → TermsTemplate`, `GiftCardTransaction.giftCardId →
GiftCard`, `PointAccount.memberId → Member`, `PointAdjustmentRequest.memberId →
Member`, `PointLot.accountId → PointAccount`, and the four SetNull edges below)
gets a composite FK `(X_id, organizationId) → X(id, organizationId)`; each
referenced table carries `@@unique([id, organizationId])` as the target.

**SetNull references** are the exception. `Event.memberId`, `GiftCardTransaction
.memberId`, `CampaignApplication.variantId` and `Notification.templateId` are
optional and declared `onDelete: SetNull`. A composite FK with `ON DELETE SET
NULL` would also null `organizationId`, and PostgreSQL 14 has no
`SET NULL (columns)` (that lands in 15). Instead each SetNull edge uses:

1. a composite FK `(X_id, organizationId) → X(id, organizationId)` with
   `ON DELETE NO ACTION … DEFERRABLE INITIALLY DEFERRED` for the cross-org
   guarantee, and
2. a `BEFORE DELETE` trigger on the parent that sets only the FK column to
   `NULL`, leaving `organizationId` intact.

The trigger runs before the deferred `NO ACTION` check, so deleting a parent with
children neither nulls their org nor trips the constraint.

---

## 3. Table classification

### 3.1 Tenant-scoped (RLS on `organization_id`)

Every business table gets `organizationId` + a policy
`USING (organization_id = current_setting('app.organization_id')::text)` (and a
matching `WITH CHECK`), under `FORCE ROW LEVEL SECURITY`:

`Program`, `Member`, `PointAccount`, `PointTransaction`, `PointLot`,
`PointExpiryReminder`, `PointAdjustmentRequest`, `PointRule`, `Tier`,
`MemberTier`, `Campaign`, `CampaignVariant`, `CampaignApplication`, `Segment`,
`Coupon`, `CouponRedemption`, `GiftCardBatch`, `GiftCard`, `GiftCardTransaction`,
`Reward`, `RewardRedemption`, `Badge`, `MemberBadge`, `NotificationTemplate`,
`Notification`, `CoalitionConfig`, `CoalitionAccount`, `CoalitionTransaction`,
`WebhookSubscription`, `MemberDevice`, `MemberNotificationPreferences`,
`TermsTemplate`, `Event`, `AuditLog`.

This includes the child tables that today lack `programId`
(`MemberTier`, `CampaignApplication`, `CouponRedemption`, `RewardRedemption`,
`MemberBadge`, `GiftCard`, `Notification`). They need `organizationId` (or a
policy that joins through their parent) so that "no context → `TenantContextMissing`
/ zero rows" holds for _every_ table, not just the ones with `programId`.

### 3.2 Global (no RLS)

These are read **before** tenant context is established (to establish it), or are
themselves the tenant/identity roots:

| Table                                                 | Why global                                                                                                                                |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `Organization`                                        | The tenant root; read by id to establish context                                                                                          |
| `User`                                                | Cross-org identity; a person belongs to many orgs                                                                                         |
| `OrganizationMembership`                              | The identity↔org join, read during auth to resolve role/org                                                                               |
| `AdminSession`, `Session`, `MagicLinkToken`           | Opaque session/token lookups that happen before any org is known                                                                          |
| `PersonalAccessToken`, `MemberSessionToken`, `ApiKey` | Credential lookup by opaque hash/prefix; the secret _is_ the authorization, and there is no "list all" path — so RLS on them buys nothing |

Credential rows still carry `organizationId` (denormalized) so the **admin list
routes** can filter by org at the application layer; they are simply not
RLS-protected because the auth-time lookup must run without context.

The one pre-context read of a tenant table — resolving `programId → organizationId`
— goes through the `SECURITY DEFINER` function (§2.5), never a direct `Program`
read under the app role.

---

## 4. Migration from 1.9.x (expand → backfill → contract)

All steps are additive and reversible until the final `NOT NULL`/RLS-`enforce`
step. `TENANCY_RLS=off|audit|enforce` gates the behavior and advances
`off` → `audit` (observe) → `enforce` (block); new installs default to `enforce`,
upgrades start at `off` and move through `audit` → `enforce`. Role provisioning
and the two URLs (§2.3) ship first and are orthogonal to the schema migration.

1. **Expand (reversible: drop).** Create `Organization`, `User`,
   `OrganizationMembership`; add nullable `organizationId` to every business
   table plus `Program.organizationId` and `Program.@@unique([id, organizationId])`;
   add the composite FK on every `programId` table (with `MATCH SIMPLE` it only
   enforces once `organizationId` is non-null). Add `ApiKey.keyHash` +
   `ApiKey.prefix`. `AdminUser` and all existing behavior keep working through a
   compatibility path (`AdminUser → (User, membership)`) that lives for **two
   releases**.
2. **Backfill (idempotent, resumable, batched).** Create a single `default`
   `Organization`. Assign every existing `Program` to it. Copy `organizationId`
   into every child row by join (batch 10k rows, outside peak). Convert each
   `AdminUser` into one `User` (by email) + one `OrganizationMembership` in the
   default org with its current `role` and `programIds = [its programId]`.
   Hash every `ApiKey.key` into `keyHash` + `prefix`.
   `pnpm --filter @loyaltyos/api tenancy:backfill --dry-run` first. A
   `tenancy:move-program <programId> <organizationId>` script moves a program to
   a new or existing organization later, updating the composite-key rows
   atomically in one transaction (with tests).
3. **Contract (partially reversible).** Set `organizationId NOT NULL` (the
   composite FK is now fully enforced) and create composite indexes
   `(organizationId, …)`. RLS then advances through three states, each idempotent
   and reversible; **only `enforce` installs database policies**:
   - **`off`** — the extension is a pass-through and no policies are installed
     (the default; identical to an un-extended client).
   - **`audit` (observe)** — the extension logs and counts every tenant-scoped
     query that runs without context, but installs **no** database policies, so
     those queries still return data. This is the safe observation phase while
     the not-yet-org-scoped worker sweeps (§7 PR 11) are still running — Postgres
     cannot "log-only" a denial, so audit must not install the policies.
   - **`enforce` (block)** — `ENABLE`/`FORCE ROW LEVEL SECURITY` plus the
     org-isolation policy is installed on every tenant table; a no-context query
     throws `TenantContextMissing` at the application layer (raw `$queryRawUnsafe`
     reads zero rows). Enabling `enforce` is gated on **PR 11** (worker sweeps
     org-scoped) and the **RLS benchmark gate** (PR 14).
     Drop the `AdminUser` compatibility path after the two-release window (the
     `ApiKey.key` plaintext column was dropped early, in PR 9, for the security
     goal).

Self-hosted single-program installs: the `default` org is created once; from the
user's point of view nothing changes — same credentials, same program, RLS
always scoped to the one org.

---

## 5. Impact

- **API.** `request.programId` remains; the auth plugin additionally derives
  `request.organizationId` (directly from the credential's owner, or via
  `Program.organizationId` / `app_org_for_program`). Route policy and
  `can(role, permission)` are unchanged except that `role` comes from the active
  membership. `X-Program-Id` may only narrow to a program of the same
  organization (already enforced today for PAT/member-token/API-key).
- **Admin UI.** A user with one membership sees no change. A user with two
  memberships gets an **organization selector** in the top bar; switching it
  swaps the active membership (and thus the visible program set and role).
- **MCP.** PATs resolve through their membership, so MCP tools are automatically
  scoped to the token's organization; no new wiring beyond the auth change.
- **Configuration.** `DATABASE_URL` (app role) and `MIGRATION_DATABASE_URL`
  (owner) replace a single URL; `.env.example`, `docker-compose.yml`, and the
  Helm values are updated, and the boot guard refuses to start on a
  superuser/BYPASSRLS connection under `audit`/`enforce`.
- **Documentation.** `UPGRADING.md` gains the tenancy steps (role provisioning,
  backfill command, `tenancy:move-program`, `TENANCY_RLS` transition); new docs
  describe the multi-organization model.
- **Existing users.** Nothing visible changes in a single-program install. The
  only observable differences are the presence of the default organization, the
  two URLs, and the (optional) hashing of API keys.

---

## 6. Risks and performance

**Measured overhead (mechanism only — RLS predicates land in PR 5).** These
numbers isolate the cost of establishing tenant context on `POST /api/v1/events`
(earn with lots). Valid benchmark conditions: compiled `dist` bundle
(`NODE_ENV=production`, `LOG_LEVEL=warn`, no tsx/watch), Prisma pool with an
explicit `connection_limit=20`, and a **non-saturating baseline** — concurrency 10
is where `off` keeps p95 < 60 ms (58.93 ms local); concurrency 20 is 2× that.
A keep-alive generator holds 10 (resp. 20) requests in flight across 50
round-robin members, 3000 requests per run; the table shows p95, with full
p50/p95/p99 in the benchmark logs (throughput ≈ concurrency / mean latency, since
the generator is closed-loop). Two environments: local and 1 ms one-way latency
toward Postgres (TCP proxy).

| Mechanism                                | Local p95 (C10 / C20) | 1 ms p95 (C10 / C20) | Overhead vs off (local) | Overhead vs off (1 ms) |
| ---------------------------------------- | --------------------- | -------------------- | ----------------------- | ---------------------- |
| off (baseline)                           | 58.93 / 135.69 ms     | 118.52 / 222.73 ms   | —                       | —                      |
| batch-per-query (shipped, `enforce`)     | 113.97 / 236.19 ms    | 258.11 / 507.73 ms   | +93 % / +74 %           | +118 % / +128 %        |
| A — transaction-per-request + savepoints | — (not re-measured)   | 186.05 / 335.75 ms   | —                       | +67 % / +61 %          |
| C — app-layer filter (no `set_config`)   | 83.43 / 169.73 ms     | 132.97 / 262.40 ms   | +42 % / +25 %           | +12 % / +18 %          |
| C + RLS on sensitive tables              | 100.80 / 190.38 ms    | 153.75 / 253.92 ms   | +71 % / +40 %           | +30 % / +14 %          |

**Why batch-per-query is expensive.** Each loose query is wrapped in
`$transaction([set_config, query])` — a `BEGIN` + `set_config` + query + `COMMIT`
cycle, ~3 extra round trips per query. `POST /events` fans out across ~15–20
loose queries (idempotency lookup, member/account resolution, metric writes), so
the overhead compounds with latency. The interactive earn transaction already
sets `set_config` once, so the ledger itself is not the problem.

**A (transaction-per-request + savepoints) — implemented (PR 14).** Prisma 7.10.1
(PR 13) lands nested interactive transactions, so the corrected design is now
buildable: one ambient transaction per request, `set_config('app.organization_id',
…)` once, and the ledger's interactive `$transaction` nests inside it via
`SAVEPOINT`/`RELEASE`/`ROLLBACK TO SAVEPOINT` — so the P2002 idempotency catches
keep working, and the `FOR UPDATE` lock stays on the same connection. This removes
the per-query `set_config` + `BEGIN`/`COMMIT` wrapper entirely without sacrificing
the RLS backstop. **Measured (PR 14, 2026-12-09) — the mechanism is correct but
fails the flip criterion** (see the benchmark-results block below): p95
186.05 / 335.75 ms at 1 ms latency (+67 % / +61 % over the same-session `off`
baseline), throughput 65.93 / 69.09 req/s (60 % / 59 % of `off`), and API CPU
15.14 / 13.91 ms/req (+106 % / +61 %). `ENFORCE_BENCHMARK_PASSED` stays `false`;
the fallback is prototype C + RLS (the plan-B issue).

**How prototype A works.**

- **Ambient-transaction primitive** (`packages/tenancy`): a second
  `AsyncLocalStorage` (`getAmbientTx` / `runWithAmbientTx`) holds the ambient
  transaction client alongside the tenant context. `runDetached(fn)` clears only
  the ambient slot — fire-and-forget work falls back to the existing
  batch-per-query path while still resolving the tenant via `getTenant()`.
- **Extension routing** (`extension.ts`): when `getAmbientTx()` is set, every
  operation (`$allOperations` / `$queryRaw` / `$executeRaw`) executes on the
  ambient client with no per-query `set_config`; `client.$transaction(fn)`
  delegates to `ambientTx.$transaction(fn)` so the ledger nests as a real
  `SAVEPOINT` (Prisma 7.5+).
- **Opt-in route set** (`apps/api/src/plugins/ambient-tx.ts`): a route joins the
  ambient transaction only if listed in `AMBIENT_ROUTES` — currently `POST
/events`, `GET /members`, `GET /members/:id`, `GET /members/me`, `GET /rewards`,
  `GET /rewards/:id` — each reviewed to contain **no external HTTP** and to route
  every caught DB error (P2002 / idempotency) through a savepoint. New routes
  default to batch-per-query. The contract test (`ambient-tx-contract.test.ts`)
  pins the set against the Fastify route catalog and asserts that external-I/O and
  non-savepoint routes (giftcards validate/redeem for Redis locks; `POST
/members/:id/adjust` for a P2002 outside a savepoint) stay batch-per-query.
- **Deferred commit**: a `preHandler` opens the ambient transaction and issues the
  single `set_config`; `onSend` commits, `onError` rolls back. `done()` is called
  inside the `runWithAmbientTx` scope so the ambient context propagates into the
  handler (the same `done()`-inside-ALS pattern `auth.ts` uses).
- **DB backstop**: `SET LOCAL statement_timeout` and `SET LOCAL
idle_in_transaction_session_timeout` bound any ambient transaction a bug leaves
  open. Knobs: `TENANCY_TX_STATEMENT_TIMEOUT_MS` (default 5000) and
  `TENANCY_TX_IDLE_TIMEOUT_MS` (default 10000).
- **Outgoing-HTTP guard** (test-only): the ambient-route suite stubs `fetch` to
  throw while `getAmbientTx()` is set, so a route that leaks an external call
  under an open transaction fails loudly rather than holding a connection.
- **Gating**: `TENANCY_RLS=off` leaves the plugin inert (no ambient transaction),
  and the ambient transaction opens only when tenant context exists. `audit` and
  `off` observe at the application layer; only `enforce` installs RLS policies.

**Benchmark results (PR 14, 2026-12-09).** Run against the compiled bundle
(`NODE_ENV=production`, `LOG_LEVEL=warn`) as the `loyaltyos_app` role through the
1 ms one-way TCP latency proxy (`:5434 → :5432`), `connection_limit=20`, 50
round-robin members, C10 and C20 closed-loop (`apps/api/benchmark/events.js`).
`off` and `audit` measured back-to-back in the same session; `off` is the
same-session baseline the flip criterion compares against.

| Mode                  | C10 p50 / p95 / p99 (ms) | C20 p50 / p95 / p99 (ms) | Throughput C10 / C20 (req/s) | CPU/req C10 / C20 (ms) |
| --------------------- | ------------------------ | ------------------------ | ---------------------------- | ---------------------- |
| `off` (baseline)      | 91.08 / 111.63 / 140.93  | 176.79 / 208.02 / 254.71 | 108.998 / 117.39             | 7.34 / 8.66            |
| `audit` (prototype A) | 153.41 / 186.05 / 217.86 | 282.67 / 335.75 / —      | 65.93 / 69.09                | 15.14 / 13.91          |

**Flip-criterion evaluation (all four must pass; all four fail).**

| Criterion                    | Threshold        | C10 (vs off)      | C20 (vs off)      | Result |
| ---------------------------- | ---------------- | ----------------- | ----------------- | ------ |
| p95 vs `off`                 | ≤ +15 %          | 186.05 ms (+67 %) | 335.75 ms (+61 %) | FAIL   |
| absolute p95 at 1 ms         | < 150 ms         | 186.05 ms         | 335.75 ms         | FAIL   |
| throughput at saturation     | ≥ ~85 % of `off` | 65.93 (60.5 %)    | 69.09 (58.9 %)    | FAIL   |
| API CPU per request vs `off` | ≤ +15 %          | 15.14 ms (+106 %) | 13.91 ms (+61 %)  | FAIL   |

The `off` baseline is unchanged (the ambient plugin is inert in `off` mode), so
there is no regression to gate; the mechanism simply does not meet the budget at
1 ms latency. Statement-level logging showed a single request issuing ~104
statements, of which ~84 % are post-commit fire-and-forget work (see the PR #111
verification below): the ambient transaction does **not** serialize every
statement — it holds one connection for the 17 in-request statements while the
87 post-commit statements run concurrently on detached connections. The mechanism
is correct (one `set_config`, real
`SAVEPOINT`s, P2002 idempotency preserved, `off` mode a no-op), so the code stays
as a gated, opt-in path; it is not approved for `enforce`. **Decision: keep
`ENFORCE_BENCHMARK_PASSED = false` and open the plan-B issue (prototype C + RLS).**

**PR #111 verification (2026-12-10).** PR #111 merged prototype A without the two
benchmark measurements that were its merge condition; they were run afterward in
the §6 harness (compiled `dist`, `connection_limit=20`, 1 ms one-way latency, 50
round-robin members, C10/C20 closed-loop).

| Gate                              | d3804c4 (pre-#111) | main (post-#111) | Result                        |
| --------------------------------- | ------------------ | ---------------- | ----------------------------- |
| `off` C20 p95 (ms)                | 231.42             | 231.20           | no regression                 |
| `off` C10 p95 (ms)                | 128.52             | 113.34           | within noise (transient tail) |
| `audit` C10 p95 (ms) — batch vs A | 293.95 (batch)     | 248.07 (A)       | A -15.6 %                     |
| `audit` C20 p95 (ms) — batch vs A | 589.76 (batch)     | 529.80 (A)       | A -10.2 %                     |
| `audit` throughput — batch vs A   | —                  | ~21 % higher     | A better                      |

Both gates pass: `off` does not regress, and prototype A is **not worse** than
batch-per-query (it is ~10-16 % better at p95 and ~21 % higher throughput) — the
premise #111 set out to validate.

**Statement breakdown (single `POST /events`, purchase amount 100, bench-016).**
Statement-level logging counts **104 statements** for one request:

- **17 in-request** — serialized on the ambient connection (idempotency lookup,
  member resolution, org derivation, event insert, the `earn` ledger transaction,
  and the `processed` update).
- **87 post-commit** — fire-and-forget, drained after commit and run concurrently
  on detached connections: 41 data statements + 23 `set_config` + 23 `COMMIT`.

This refutes the earlier claim that the ambient transaction serializes every
statement — **~84 % of the statements are post-commit and concurrent.** The real
cost is the post-commit fan-out: each `runAfterCommit` task re-runs on its own
detached connection through the batch-per-query wrapper (a `set_config` + `COMMIT`
per query), so the 41 detached data statements carry 46 extra round trips. Seed
active-cardinality for bench-016: **2 purchase rules, 1 campaign** (BONUS_POINTS,
not triggered by `purchase`), **3 tiers, 2 badges, 16 notification templates**.

**CPU profile (audit vs off).** `node --cpu-prof` on the request path
(non-idle/non-boot) attributes the +106 % CPU/request almost entirely to the
Prisma/DB layer:

- Prisma query engine (client.js + query-engine WASM + query compiler + result
  parsing): `off` ~612 → `audit` ~1705 samples (~89 % of the increase).
- Tenancy interceptor JS (extension + deferred-commit plugin): `off` 90 → `audit`
  92 samples (~0 change).

The +106 % CPU/request is **not** the tenancy interceptor JS or the deferred-commit
plugin JS — it is the extra DB round trips (the 46 `set_config`+`COMMIT` on the
post-commit path plus per-query transaction wrapping) landing in the Prisma
query-engine layer. Round-trip reduction therefore targets the post-commit fan-out
and the redundant in-request reads, not the tenancy extension itself.

**C (app-layer filter) — cheap but forfeits the database backstop.** A Prisma
extension injects `organizationId` into the `where` of every read/update/delete
and the `data` of every create on the §3.1 tables, with no `set_config`. It is
the cheapest mechanism (+42 % / +12 % p95), but enforcement lives only in the
application layer:

- **Raw queries pass through unfiltered.** `$queryRaw`/`$executeRaw` are not
  rewritten, so the ledger's `SELECT … FOR UPDATE` (`lockAccount`, `consumeLots`)
  and the `app_org_for_program` resolver read across tenants unless manually
  scoped — a permanent manual-review surface every future raw query must opt
  into.
- **No database-level backstop.** Any code path that bypasses the extended
  client (a new raw query, a query against the base client) silently leaks. RLS
  is the only guarantee that survives a missed call site; C has none.
- **Behavior change.** `findUnique` is rewritten to `findFirst` (compound-unique
  selectors are flattened), which returns `null` on not-found instead of
  throwing `P2025`.

**C + RLS on sensitive tables — defense in depth, partial coverage.** Run C's
app-filter on all §3.1 tables and additionally enforce RLS on the seven that
hold customer data and the ledger (Member, PointAccount, PointTransaction,
PointLot, CoalitionConfig, CoalitionTransaction, AuditLog). Cost is +71 % /
+30 % p95. The DB backstop now covers the most sensitive rows, but the remaining
28 tenant tables still depend on the app filter alone.

**Decision.** Batch-per-query stays **available but not approved for `enforce`
in production**. The mechanism is implemented and gated behind `TENANCY_RLS`
(default `off`, a no-op); it is the only one that enforces isolation at the
database layer across all 35 tenant tables (including the raw `FOR UPDATE`
reads, which respect RLS), but its +74–128 % p95 overhead fails the budget.
Flipping `enforce` in production was gated on two conditions, both now resolved:

1. the **Prisma upgrade** (§7 PR 13) landing nested `tx.$transaction` savepoints
   (v7.5.0) — which let prototype A be built; and
2. the **RLS benchmark** (§7 PR 14) — which **failed** for prototype A
   (+67 % / +61 % p95, throughput 60 % / 59 % of `off`, CPU +106 % / +61 %), so
   `ENFORCE_BENCHMARK_PASSED` stays `false`.

Prototype A is correct but too slow at 1 ms latency, so the enforcement path
falls back to **plan B: prototype C + RLS on sensitive tables** (app-layer filter
plus a database backstop on the seven customer/ledger tables; +30 % / +14 % p95
at 1 ms in the §6 table). Until plan B lands, the only shipped mode is `off`. C
alone is benchmark-only (it forfeits the database backstop entirely).

**Other risks.** Backfill on large tables (`PointTransaction`) must be batched
and resumable. The composite FK adds a constraint check on writes — measured in
the benchmark. The `loyaltyos_app` role must never be granted `BYPASSRLS` — a CI
test asserts this, and the boot guard enforces it at runtime.

**Phase 3e fan-out benchmark (2026-12-14) — constant-arrival-rate, concurrency 10.**
The post-commit fan-out worker (`events.fanout`, BullMQ) runs the tier/badge/
notification writes as one transaction per event. The 2026-12-13 run measured the
API's _ingest_ ceiling under closed-loop load (873–982 req/s) but could not see the
sustainable end-to-end rate, because the worker at BullMQ's default **concurrency 1**
fell ~50× behind and the queue grew unboundedly at every rate. This run re-measures
with the worker at **concurrency 10** (`FANOUT_WORKER_CONCURRENCY=10`,
`WORKER_DB_POOL_SIZE=15`) and an **open-loop constant-arrival-rate** driver
(`apps/api/benchmark/events-constant-rate.js`) in five 5-minute steps (40→120 req/s),
so the sustainable rate — the rate where the fan-out queue stays flat and the
commit→fan-out lag stays bounded — is directly observable. Conditions match §6:
compiled `dist` (`NODE_ENV=production`, `LOG_LEVEL=warn`), `connection_limit=20`,
1 ms one-way latency toward Postgres (`benchmark/latency-proxy.mjs` :5434→:5432),
`RATE_LIMIT_DISABLED=1` (noted), Docker Postgres + Redis, 50 round-robin members,
`TENANCY_RLS=off` and `audit` (app role `loyaltyos_app`). API `p95` from k6;
commit→fan-out lag and queue depth from `benchmark/report.mjs` (Postgres) and the
API/worker `/metrics` sampler.

| Step (req/s) | completed (off / audit) | p95 commit→fan-out (s) off / audit | queue first→last (max) off / audit | CPU/purchase (ms) off / audit |
| ------------ | ----------------------- | ---------------------------------- | ---------------------------------- | ----------------------------- |
| 40           | 11,993 / 11,993         | 0.13 / 0.14                        | 0→0 (2) / 0→0 (1)                  | 12 / 14                       |
| 60           | 17,996 / 17,996         | 0.14 / 0.15                        | 0→0 (1) / 0→0 (0)                  | 10 / 12                       |
| 80           | 23,957 / 23,996         | 20.41 / 43.25                      | 0→1478 / 0→2692                    | 8 / 10                        |
| 100          | 29,996 / 29,997         | 173.82 / 293.27                    | 1549→10207 / 2897→14600            | 8 / 10                        |
| 120          | 35,997 / 35,994         | 568.41 / 726.52                    | 10764→28244 / 15257→34754          | 7 / 9                         |

**Finding: the sustainable end-to-end rate is ~60 req/s, still below the ~110 req/s
baseline.** The queue stays flat (0) through the 60 req/s step in both modes, then
grows unboundedly from 80 req/s upward; commit→fan-out p95 lag is 0.14 s (`off`) /
0.15 s (`audit`) at 60 req/s and blows past the 5 s budget by the 80 req/s step. The
API is not the constraint — API p95 is flat at 55.19 ms (`off`) / 79.72 ms (`audit`)
across all steps — the fan-out worker is, even at concurrency 10. Each fan-out job
issues ~30 sequential queries on one transaction, and at ~2.9 ms/query through the
1 ms proxy that serializes to ~87 ms per job (~115 events/s theoretical at
concurrency 10); the measured ~60/s is lower, so the worker is still latency-bound on
the fan-out query fan-out. Reaching the ~110 req/s target requires either a higher
`FANOUT_WORKER_CONCURRENCY` (with a matching `WORKER_DB_POOL_SIZE`) or fewer round
trips per job (batched tier/badge/notification writes).

**Statement count and CPU.** Statement-level logging per fan-out job (off vs audit)
shows `off` issues **0** `set_config` and `audit` issues **1** — the job already runs
inside a single `db.$transaction`, so its queries are _not_ wrapped one-by-one. This
corrects the 2026-12-13 "~4.5× CPU per fan-out event" note, which was an artifact of
the concurrency-1 measurement. Total CPU per purchase is 10.02 ms (`off`: API 2.46 +
worker 7.56) vs 11.92 ms (`audit`: API 3.70 + worker 8.22); `audit` adds ~+19 % over
`off`.

**Merge-criterion evaluation (PR #116, concurrency 10).**

| Criterion                           | Threshold    | Measured    | Result |
| ----------------------------------- | ------------ | ----------- | ------ |
| sustainable end-to-end rate         | ≥ ~110 req/s | ~60 req/s   | FAIL   |
| p95 commit→fan-out at sustainable   | ≤ 5 s        | 0.14–0.15 s | PASS   |
| total CPU/purchase (`audit` vs off) | ≤ +15 %      | +19 %       | FAIL   |

The gate does **not** pass: at concurrency 10 the fan-out worker sustains ~60 req/s,
roughly half the ~110 req/s baseline. PR #116 must not merge on this result; the
worker's round-trip count or its concurrency must change first.

**Phase 3e follow-up (2026-12-15) — fair `main` baseline, realistic members, concurrency sweep.**

The run above left two biases: `main` (in-process fire-and-forget fan-out, no queue)
had never been measured under the same constant-arrival-rate harness, and every run
used 50 hot round-robin members. This follow-up corrects both and sweeps
`FANOUT_WORKER_CONCURRENCY` (10/20/30) with 5,000 members. Method matches the run
above (compiled `dist`, `connection_limit=20`, 1 ms one-way latency, open-loop
constant-arrival-rate in five 5-minute steps 40→120 req/s, `RATE_LIMIT_DISABLED=1`,
`off` and `audit`). `main` is measured at `bc62431` (worktree), which has no
`fanoutCompletedAt`; its completion is measured via `Member.lastActiveAt` (updated
fire-and-forget after commit), so "caught up" means `lastActiveAt` ≥ the member's max
`processedAt`.

**Main (in-process fan-out) — no queue.** `main` runs tier/badge/notification writes
as fire-and-forget `runAfterCommit` callbacks in the API process. In `off` these run
immediately outside any transaction; in `audit`, `POST /events` is an ambient route,
so the request holds one ambient transaction and the callbacks drain after commit on
the **same 20-connection pool**.

| members | mode  | 40     | 60     | 80     | 100    | 120    | sustained   | outcome                                                         |
| ------- | ----- | ------ | ------ | ------ | ------ | ------ | ----------- | --------------------------------------------------------------- |
| 50      | off   | 11,993 | 17,997 | 23,998 | 23,633 | 20,317 | ~80 req/s   | drops at 100+; `lastActiveAt` tail −3.28 s (264 events, 0.27 %) |
| 50      | audit | 11,992 | 14,096 | 1,004  | 0      | 0      | 40–60 req/s | **crashes at 80** (P2028 pool exhaustion)                       |
| 5,000   | off   | 11,993 | 17,997 | 23,993 | 26,230 | 25,419 | ~80 req/s   | drops at 100+; `lastActiveAt` tail −2.47 s                      |
| 5,000   | audit | 11,992 | 3,411  | 0      | 0      | 0      | 40 req/s    | **crashes at 60** (P2028 pool exhaustion)                       |

Main's in-process fan-out is **non-viable under `audit`**: the unbounded
fire-and-forget callbacks compete with request transactions for the same 20-connection
pool, saturate it, and the ambient-transaction open times out (P2028, "Unable to start
a transaction in the given time") — the uncaught exception kills the process. It fails
earlier with 5,000 members (60 req/s) than with 50 (80 req/s): 50 members also has
hot-row lock contention that slows the callbacks, whereas 5,000 members lets them
complete faster and queue more aggressively against the pool. In `off` mode main
sustains ~80 req/s — higher than the queue at concurrency 10 — but is **non-atomic**:
the fire-and-forget `lastActiveAt` write trails the commit (p50 −2.5 to −3.3 s), so a
crash loses the tail of the fan-out.

**Branch (queue fan-out) — concurrency sweep, 5,000 members, `off`.** p95 commit→fan-out
lag per step; the worker pool is `concurrency + 5`.

| conc | 40   | 60   | 80   | 100    | 120    | sustainable | PG conns (API+worker) | CPU/purchase @ sustainable |
| ---- | ---- | ---- | ---- | ------ | ------ | ----------- | --------------------- | -------------------------- |
| 10   | 0.13 | 0.13 | 9.15 | 123.70 | 381.71 | ~60 req/s   | 35 (20+15)            | ~9 ms                      |
| 20   | 0.13 | 0.13 | 0.14 | 0.15   | 5.22   | ~100 req/s  | 45 (20+25)            | ~9 ms                      |
| 30   | 0.13 | 0.14 | 0.14 | 0.16   | 0.25   | ≥120 req/s  | 55 (20+35)            | ~11 ms                     |

Concurrency scales the sustainable rate roughly linearly (~+40 req/s per +10 workers):
concurrency 10 is stuck at ~60 req/s, 20 reaches ~100 req/s, and 30 clears the full
40→120 req/s ladder with p95 lag ≤ 0.25 s and a flat queue. Each +10 concurrency costs
+10 Postgres connections (worker pool `concurrency + 5`). CPU per purchase is roughly
constant (~9–11 ms) across concurrencies — the fan-out is query-count-bound, not
CPU-bound.

**Query breakdown of one fan-out job (`runFanoutWrites`, purchase).** 17 sequential
statements steady-state; +4 on a tier upgrade (downgrade + re-create), +4 on first
badge unlock (2 badges × org lookup + upsert). `audit` adds one `set_config` at the
transaction start (the job already runs in one `db.$transaction`, so its queries are
not wrapped one-by-one).

| Phase                                                                        | statements | redundant reads                                                                                         |
| ---------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------- |
| resolve: event read, `lastActiveAt` write, earn-tx lookup                    | 3          | —                                                                                                       |
| tiers: member aggregate, tier list, current tier                             | 4          | `findCurrentTier` re-reads `memberTiers` already in the aggregate                                       |
| badges: member aggregate (again), active badges, unlocked ids, recent events | 5          | aggregate is a full duplicate of the tiers aggregate; recent-events overlaps the aggregate's event scan |
| notifications: member (again), templates, prefs, `createMany`                | 4          | member read is the third member load                                                                    |
| completion: `fanoutCompletedAt`                                              | 1          | —                                                                                                       |

Groupings: drop `findCurrentTier` (−1); share one member aggregate between tiers and
badges (−2); filter recent events from the aggregate's event scan in memory (−1); reuse
the aggregate's member for notification locale (−1); upsert badges with the job's
already-known `organizationId`, dropping the per-badge org lookup (−2 on unlock).
**Measured (this PR): steady state 17 → 12 (−29 %); first purchase 23 → 16 (−30 %).**
The four member/event reads collapse to one aggregate, which is the bulk of the saving.
The theoretical worst (a tier downgrade + re-create plus two badge unlocks) is
25 → 18; the benchmark's first-purchase seed unlocks fewer badges, landing at 16.

**Comparative table (main in-process vs queue, 50 and 5,000 members).**

| variant         | members | mode  | sustained   | p95 lag @ sustained        | atomic      |
| --------------- | ------- | ----- | ----------- | -------------------------- | ----------- |
| main in-process | 50      | off   | ~80 req/s   | — (`lastActiveAt` −3.28 s) | no          |
| main in-process | 50      | audit | 40–60 req/s | —                          | crash at 80 |
| main in-process | 5,000   | off   | ~80 req/s   | — (`lastActiveAt` −2.47 s) | no          |
| main in-process | 5,000   | audit | 40 req/s    | —                          | crash at 60 |
| queue conc 10   | 50      | off   | ~60 req/s   | 0.14 s                     | yes         |
| queue conc 10   | 50      | audit | ~60 req/s   | 0.15 s                     | yes         |
| queue conc 10   | 5,000   | off   | ~60 req/s   | 0.13 s                     | yes         |
| queue conc 20   | 5,000   | off   | ~100 req/s  | 0.15 s                     | yes         |
| queue conc 30   | 5,000   | off   | ≥120 req/s  | 0.25 s                     | yes         |

**Decision (updated).** The queue (PR #116) is the only atomic path: at
`FANOUT_WORKER_CONCURRENCY=30` it clears the ~110 req/s target (p95 lag 0.25 s, flat
queue) at 55 total Postgres connections, and its per-job cost can drop a further ~29 %
with the query grouping above. `main`'s in-process fan-out is faster in `off` mode
(~80 req/s) but non-atomic, and it crashes under `audit` at 40–80 req/s, so it cannot
carry the enforcement path.

**Merge decision (2026-12-15).** PR #116 merges at the conservative defaults
(`FANOUT_WORKER_CONCURRENCY=10`, `WORKER_DB_POOL_SIZE=15`), and the merge criterion is
adjusted accordingly. The original gate — sustain ≥ ~110 req/s at the default
concurrency — no longer holds, because the queue changes _what_ the criterion is
protecting against:

- **Atomic and durable.** Each fan-out is one idempotent transaction enqueued after
  commit, with a recovery sweep that re-enqueues any event whose fan-out never
  completed. A crash or restart no longer loses the tier/badge/notification tail —
  `main`'s in-process fan-out drops the `lastActiveAt` tail (−2.5 to −3.3 s) and loses
  it on crash.
- **Does not crash under `audit`.** `main` in-process fan-out saturates the shared
  pool and dies with an uncaught P2028 at 60–80 req/s. The queue fan-out runs on its
  own pool and never competes with request transactions. The uncaught-P2028 crash is
  additionally fixed in this PR: pool exhaustion now returns a 503
  `DATABASE_UNAVAILABLE` (counted and logged), and an `unhandledRejection` handler
  logs and counts instead of silently killing the process.
- **Scales by concurrency or replicas.** Sustainable rate rises ~+40 req/s per +10
  concurrency (10 → ~60, 20 → ~100, 30 → ≥120 req/s), and BullMQ workers on the same
  `events.fanout` queue split work across replicas, so the ceiling is raised by
  configuration, not by a code change.

The numbers stay as written above: `main` in-process sustains ~80 req/s in `off` but
is non-atomic, and crashes under `audit` at 40–80 req/s; the queue at concurrency 10
sustains ~60 req/s with a bounded, flat-queue p95 lag (0.14–0.15 s). Shipping the queue
at conservative defaults is strictly safer than `main` under `audit` (which is
non-viable), and the round-trip reduction (17 → 12, −29 %) is a separate follow-up PR
that raises the concurrency-10 ceiling without touching the merge gate.

**Phase 3e re-measurement (2026-12-17) — `off` / `audit` / `enforce` with the queue and
PR #120 (17→12).** Re-runs the §6 criterion in real `TENANCY_RLS=enforce` (RLS policies
installed, `loyaltyos_app` role) — not just `audit` — with the queue (PR #116) and the
query grouping (PR #120, 17→12) both included. Conditions match the prior runs: compiled
`dist` (`NODE_ENV=production`, `LOG_LEVEL=warn`), `connection_limit=20`, 1 ms one-way
latency proxy (`:5434→:5432`), 50 round-robin members, `START_INLINE_WORKERS=false`
(worker on :3003), `WORKER_DB_POOL_SIZE=concurrency+5`, `RATE_LIMIT_DISABLED=1`.
Closed-loop (`events-single.js`, constant-VUs, 60 s per scenario) for the §6 latency/CPU
criterion; constant-arrival-rate (`events-constant-rate.js`, five 5-minute steps
40→120 req/s) for the sustainable end-to-end rate. One operational note: `enforce` cannot
boot with `TENANCY_ADMIN_AUTH=user` — the boot guard `assertTenancyAdminAuthReady` reads
`Program` without tenant context and throws under RLS — so this run uses
`TENANCY_ADMIN_AUTH=legacy`.

**Closed-loop.** p95 of `POST /events`, throughput at saturation (constant VUs), API CPU
per request, worker CPU per fan-out, and the resulting total CPU per purchase
(API + worker).

| mode    | C10 p95 (ms) | C20 p95 (ms) | C10 thr (req/s) | C20 thr (req/s) | C10 API CPU (ms/req) | C20 API CPU (ms/req) | worker CPU (ms/fan-out) C10 / C20 | total CPU/purchase (ms) C10 / C20 |
| ------- | ------------ | ------------ | --------------- | --------------- | -------------------- | -------------------- | --------------------------------- | --------------------------------- |
| off     | 54.87        | 55.52        | 202.5           | 417.2           | 1.97                 | 1.53                 | 4.29 / 5.69                       | 6.26 / 7.22                       |
| audit   | 74.55        | 71.35        | 151.0           | 320.5           | 2.49                 | 2.02                 | 4.21 / 5.26                       | 6.70 / 7.28                       |
| enforce | 71.78        | 71.39        | 153.0           | 321.0           | 2.45                 | 2.01                 | 4.16 / 5.26                       | 6.61 / 7.27                       |

Relative to `off` (C10 / C20): `audit` p95 +35.9 % / +28.5 %, throughput 74.6 % / 76.8 %,
API CPU +26.4 % / +32.0 %; `enforce` p95 +30.8 % / +28.6 %, throughput 75.6 % / 76.9 %,
API CPU +24.4 % / +31.4 %. **`enforce` ≈ `audit` within noise** — the RLS predicate adds
no measurable cost over the ambient transaction + `set_config` that `audit` already pays.

**Constant-arrival-rate.** p95 commit→fan-out lag (s) per step; "sustainable" is the
highest step with a flat queue and p95 lag ≤ 5 s.

`FANOUT_WORKER_CONCURRENCY=10`:

| mode    | 40   | 60   | 80   | 100   | 120    | sustainable                  |
| ------- | ---- | ---- | ---- | ----- | ------ | ---------------------------- |
| off     | 0.09 | 0.09 | 0.11 | 0.25  | 90.58  | 100 req/s                    |
| audit   | 0.11 | 0.10 | 0.10 | 2.97  | 84.93  | 80 req/s (borderline at 100) |
| enforce | 0.11 | 0.10 | 0.10 | 13.02 | 132.20 | 80 req/s                     |

`FANOUT_WORKER_CONCURRENCY=30`:

| mode    | 40   | 60   | 80   | 100  | 120  | sustainable |
| ------- | ---- | ---- | ---- | ---- | ---- | ----------- |
| off     | 0.09 | 0.09 | 0.10 | 0.10 | 0.13 | ≥120 req/s  |
| audit   | 0.11 | 0.10 | 0.11 | 0.12 | 0.20 | ≥120 req/s  |
| enforce | 0.11 | 0.10 | 0.11 | 0.15 | 0.18 | ≥120 req/s  |

At the default concurrency 10 the fan-out worker is the constraint — the API ingests at
the full arrival rate (each step commits ≈ rate × 300 events; 29,995–29,999 at the
100 req/s step), while the fan-out lag and queue depth show where the worker falls
behind in real time: `off` keeps the queue flat through 100 req/s (queue max 10, p95
0.25 s); `audit` is flat through 80 and starts to fall behind at 100 (queue reaches 266,
p95 2.97 s — still under the 5 s lag budget, so the boundary is soft); `enforce` is flat
through 80 and past the budget at 100 (queue reaches 1082, p95 13.02 s) — the RLS
predicate adds per-job DB work, so `enforce` drops one step (~20 req/s) below `off` at
this concurrency. At concurrency 30 all three modes clear the full 40→120 req/s ladder
with a flat queue (max 1–2) and p95 lag ≤ 0.20 s; the mode difference disappears once
the worker has enough concurrency. Total CPU per purchase (API + worker) is ~8–10 ms at
the sustainable rate and roughly flat across modes — the fan-out is query-count-bound,
not CPU-bound.

**Criterion decision (2026-12-17, Jaime as maintainer).** The previous flip criterion
gated only the API's _relative_ overhead (p95 ≤ +15 % and throughput ≥ 85 % of `off`),
which is no longer the right gate now that the enforcement path runs the fan-out through
a queue and the worker — not the request transaction — is the binding constraint. The
criterion for `ENFORCE_BENCHMARK_PASSED` is replaced by:

1. absolute p95 of `POST /events` < 150 ms at 1 ms latency;
2. total CPU per complete purchase (API + worker) ≤ +15 % vs `off`;
3. sustainable end-to-end rate with the recommended production multi-tenant
   configuration (`FANOUT_WORKER_CONCURRENCY=30`) equal to `off`, and ≥ 80 % of `off`
   at the default (`FANOUT_WORKER_CONCURRENCY=10`).

Today's numbers pass all three: absolute p95 is 54.87–74.55 ms (all < 150 ms); total CPU
per purchase is 6.26–7.28 ms (`audit` +7.0 % / +0.8 %, `enforce` +5.6 % / +0.7 % vs
`off`); the sustainable rate at concurrency 30 is ≥120 req/s for all three modes (equal
to `off`), and at concurrency 10 it is 100 req/s (`off`) vs 80 req/s (`audit`/`enforce`),
i.e. 80 % of `off`. `ENFORCE_BENCHMARK_PASSED` stays `false` in this PR and is flipped in
a follow-up once the enforce boot path works under `TENANCY_ADMIN_AUTH=user`.

---

## 7. Rollout as small PRs (tests per PR)

Each PR is independently mergeable and leaves the suite green. The plan grew from
10 to **14** PRs to absorb the role provisioning, the composite FK, the
`SECURITY DEFINER` function + fail-visible context, the org-scoped worker
sweeps, and the Prisma upgrade that unblocks the enforcement mechanism.

| #   | PR                                                                                                                                                                                                                                                                                                                                                                                                                                    | Tests / acceptance criteria                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **DB role provisioning + two URLs + boot guard** — migration/script creates `loyaltyos_app` (`NOSUPERUSER NOBYPASSRLS`) + grants; `DATABASE_URL` vs `MIGRATION_DATABASE_URL`; docker-compose, Helm, `.env.example`                                                                                                                                                                                                                    | app role lacks `BYPASSRLS`; boot refuses under superuser/BYPASSRLS with `audit\|enforce`; suite green under the new role                             |
| 2   | **`Organization` + `User` + `OrganizationMembership` (additive)** — schema, migration, seed `default` org; `AdminUser` compatibility path                                                                                                                                                                                                                                                                                             | migration idempotent; seed creates `default` org; existing admin tests green                                                                         |
| 3   | **`organizationId` on all tables + composite FK + backfill + `move-program`** — nullable column; `Program.@@unique([id, organizationId])`; composite FK `(programId, organizationId)→Program`; batched backfill                                                                                                                                                                                                                       | backfill idempotent/resumable; composite FK rejects divergent rows; `move-program` tests                                                             |
| 4   | **`packages/tenancy` core** — `TenantContext`, `AsyncLocalStorage`, transaction-aware Prisma `$extends` (wrap `$transaction`, batch form, raw), `SECURITY DEFINER app_org_for_program`, fail-visible `TenantContextMissing`, global-model exemption                                                                                                                                                                                   | `set_config` once per transaction; loose query batch; raw covered; raw `FOR UPDATE` respects RLS; no-context throws (`enforce`) / logs (`audit`)     |
| 5   | **RLS policies + audit mode** — generated policies; `audit` observes at the app layer only (no DB policies), `enforce` installs ENABLE/FORCE + policy; `enforce` exercised only in tests; enforce gate blocks premature provisioning                                                                                                                                                                                                  | two-org DB test: cross-org read/write denied, same-org allowed under `enforce`; `audit` leaves the DB un-policied; gate throws before PR 11          |
| 6   | **Pre-context entry points** — member login, magic link, widget `X-Program-Id`, `/auth/*` resolve org via `app_org_for_program`/cache                                                                                                                                                                                                                                                                                                 | each entry point resolves org without reading `Program` under the app role; ledger 20-run concurrency suite green under `enforce`                    |
| 7   | **`User`/membership auth flow + org selector (backend)** — login resolves membership; org switch; `AdminUser` compat for 2 releases                                                                                                                                                                                                                                                                                                   | login; role resolution; two-org user switches and sees only the active org; `admin:create` still works                                               |
| 8   | **PAT + member-token + API-key rebind** — PAT→membership, effective-role rule, org on credentials. The PAT rebind landed in PR 8 (member-token + API-key remain deferred): `PersonalAccessToken.adminUserId` stays nullable (`ON DELETE SET NULL`) as a bridge for the `TENANCY_ADMIN_AUTH=legacy` rollback and is **scheduled for removal in a later "contract" PR**.                                                                | PAT effective role `min(token, membership)`; cross-org PAT denied; member token inherits org                                                         |
| 9   | **Security: hash API keys** — `ApiKey.keyHash` + `prefix`, migration hashes existing keys, auth looks up by hash, plaintext column dropped in this PR (deviation from the M1 deferral: PR 9 removes it now for the security goal)                                                                                                                                                                                                     | migration hashes without collision; lookup by hash; plaintext no longer readable; seed shows key once                                                |
| 10  | **Security: Fastify 5 + `@fastify/helmet`** — Fastify `4.28 → 5`, `@fastify/helmet` `11 → 13` (compatible), all plugins bumped                                                                                                                                                                                                                                                                                                        | full suite (unit + MCP E2E + smoke) green                                                                                                            |
| 11  | **Workers: org-scoped sweeps** — expiry, reminders, settlement, reconciliation, token cleanup list orgs via `app_list_organization_ids()` then process per-org under the app role; flips `WORKER_SWEEPS_ORG_SCOPED` to unblock `enforce`                                                                                                                                                                                              | the listing function returns only ids and runs `SECURITY DEFINER`; per-org processing under app role; sweep tests green under `enforce`              |
| 12  | **Admin org selector + MCP + docs** — UI switcher, MCP scoping, `UPGRADING.md`, `.env.example`/docker-compose/Helm docs                                                                                                                                                                                                                                                                                                               | admin UI switch; MCP scoped; docs accurate                                                                                                           |
| 13  | **Prisma upgrade to 7.10.1 (pinned)** — `prisma`/`@prisma/client`/`@prisma/adapter-pg` pinned to exactly 7.10.1 (not `latest`, which now resolves to the Prisma 8 RC); `prisma-client` generator + `output`, `@prisma/adapter-pg`, `prisma.config.ts`; implicit m-n migration (UNIQUE INDEX → PRIMARY KEY) if present; equivalent connection pool (size/timeouts/sslmode) for app and migration roles. Prototype A is PR 14, not here | changelog verified (nested savepoints ≥ 7.5.0); full suite, RLS, upgrade.db (from v1.9.3), MCP E2E, smoke and Docker build green; no behavior change |
| 14  | **Prototype A + benchmark + report** — transaction-per-request + one `set_config` + native savepoints; k6 `POST /events` p50/p95 plus throughput (req/s at saturation) and API CPU (CPU is cost in Cloud); harness in `apps/api/benchmark/`; flips `ENFORCE_BENCHMARK_PASSED`                                                                                                                                                         | +15 % p95 AND p95 < 150 ms at 1 ms latency, AND throughput/CPU within budget, or plan B documented                                                   |

**API-key management (#97, follow-on).** Issue #97 adds create/list/revoke/rotate
for `ApiKey` from the API, CLI, and admin panel, scoped to the **active program**
(`programId`) with in-place rotation and an optional grace window
(`previousKeyHash` + `previousKeyExpiresAt`). It does **not** add
`ApiKey.organizationId`; that column stays deferred (per §1.3 and PR 8) and will
land in a later PR, before the Cloud console, alongside the other credential
rows.

**Enforce gate.** Provisioning with `TENANCY_RLS=enforce` refuses to run until the
worker sweeps are org-scoped — a `WORKER_SWEEPS_ORG_SCOPED` flag flipped by PR 11
— and until the RLS benchmark gate (PR 14) flips `ENFORCE_BENCHMARK_PASSED`
(p95, throughput and CPU within budget, §6). This prevents anyone from enabling
`enforce` before the sweeps and
the benchmark are done; `audit` remains the safe pre-`enforce` mode because it
installs no database policies.

**Prisma upgrade analysis (PR 13).** The changelog confirms nested interactive
transactions (savepoints) landed in **Prisma 7.5.0** ("nested transaction
savepoints", 2026-03-11), with a follow-up fix in 7.10.1; that is the minimum
version for prototype A (`tx.$transaction` inside the ambient request
transaction). The Rust-free query compiler (no query-engine binary) went GA in
6.16.0 for PostgreSQL and is the default in v7, which **requires driver
adapters** (`@prisma/adapter-pg`) for connection management. Whether that
compiler preserves `AsyncLocalStorage` across the adapter boundary — the bug
that broke prototype B on 5.22 — is **not documented** in the changelog and must
be verified by a spike before option B is reopened. Migration 5.22 → 7.x is a
major bump: the generator switches from `prisma-client-js` to `prisma-client`,
the Rust-engine env vars (`PRISMA_QUERY_ENGINE_*`) are removed, the client's
connection moves to the adapter, and `build.mjs` externalization plus the
bundle step must be re-validated. **No-upgrade alternative:** only
`$transaction` is denied on the interactive transaction client, so the ledger's
atomic block can run inside the ambient transaction by emitting
`SAVEPOINT`/`RELEASE`/`ROLLBACK TO SAVEPOINT` via `tx.$executeRawUnsafe` and
mapping the P2002 idempotency catch to `ROLLBACK TO SAVEPOINT` instead of
relying on `prisma.$transaction`. This avoids the upgrade but is invasive: the
points service must receive the ambient `tx` and drop its own `$transaction`
wrapper. Choose at PR 13 based on the ALS spike and the migration cost.

**Definition of Done (M1):** every business table has `organizationId NOT NULL`, a
composite FK to `Program`, and RLS `enforce` in CI; the app role is `NOSUPERUSER
NOBYPASSRLS` and the boot guard rejects superuser/BYPASSRLS connections; the
pre-context entry points resolve org via `app_org_for_program`; worker sweeps
list orgs under the owner role and process per-org under the app role; the
isolation suite runs against **two organizations × two programs**; the ledger
20-run concurrency suite passes under `enforce`; a v1.9.2 seeded DB upgrades and
is verified; the RLS benchmark report is published.

**Rollback:** `TENANCY_RLS=off`; the added columns don't break 1.9.x; the
`AdminUser` compatibility path stays for 2 releases.

---

## 8. Decisions (previously open questions)

1. **No `Tenant` in the core.** Confirmed — `Organization` is the tenant
   boundary; `Tenant` is Cloud billing/provisioning.
2. **Role names.** Keep `SUPER_ADMIN`/`OPERATOR`/`ANALYST`.
3. **Default org + move-program.** One `default` organization for existing
   installs, plus a `tenancy:move-program` script (with tests) to move a program
   to a new organization.
4. **Denormalize `organizationId`.** Yes, with the composite FK (§2.6)
   guaranteeing consistency.
5. **RLS defaults.** Upgrades `off → audit → enforce`; new installs `enforce`.
6. **API keys.** Hash-only in M1; `IntegrationClient` with scopes deferred.
7. **Benchmark.** +15 % p95 on `POST /events` AND absolute p95 < 150 ms, plus
   throughput (req/s at saturation) and API CPU within budget, on the reference
   benchmark.
8. **`AdminUser` compatibility.** Two releases.

**Out of scope for M1:** MFA (TOTP) — it ships with the Cloud platform roles, not
in the OSS tenancy foundation.
