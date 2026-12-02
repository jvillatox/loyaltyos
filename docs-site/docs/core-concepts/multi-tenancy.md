---
sidebar_position: 4
title: Multi-Tenancy
---

# Multi-Tenancy

LoyaltyOS isolates customer data behind two scopes:

- **Organization** — the hard tenant root. An organization owns one or more
  loyalty programs and is the database isolation boundary.
- **Program** — the application-level scope. Members, points, campaigns, tiers,
  and configuration all live under a program.

A single-program install is a single organization with one program. A multi-brand
or multi-environment business maps to multiple programs under one organization, or
to multiple organizations.

## Identity and access

Administration is split between **identity** and **access**:

- A **User** is a person who can log in to the admin panel.
- An **OrganizationMembership** grants that user a role (`SUPER_ADMIN`,
  `OPERATOR`, or `ANALYST`) and a set of in-scope programs within one
  organization. The same person can be a `SUPER_ADMIN` in one organization and an
  `ANALYST` in another.

The active organization and program are remembered on the session. The admin panel
shows an organization/program selector only when the admin has more than one
membership or the active organization has more than one in-scope program — a
single-org/single-program admin sees no selector at all.

## Data isolation

Every business table carries an `organizationId` column, denormalized the same way
`programId` already is, and kept consistent by a composite foreign key
`(programId, organizationId) → Program`. Queries filter by the resolved
organization and program:

```sql
SELECT * FROM "Member" WHERE "organizationId" = $1 AND "programId" = $2 AND "id" = $3;
```

PostgreSQL Row-Level Security (RLS) is the outer hard boundary; `programId`
filtering is the inner, defense-in-depth boundary. RLS advances through three
modes — `off`, `audit`, and `enforce` — controlled by `TENANCY_RLS`. See
`docs/tenancy-operators.md` for the rollout and what is still required before
`enforce` is production-ready.

## Program configuration

Each program configures independently:

- Point rules and multipliers
- Tiers and thresholds
- Campaign schedules
- Coalition provider settings
- Notification templates
- Supported languages

See the Admin UI > Settings for program-level configuration options.

## Use cases

- **Agency model** — run loyalty programs for multiple client brands from one
  deployment, each in its own organization.
- **Regional programs** — separate programs per country under a single
  organization, sharing one admin team.
- **Testing** — create a sandbox program alongside production for testing changes.
