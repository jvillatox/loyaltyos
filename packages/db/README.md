# @loyaltyos/db

Shared Prisma client for LoyaltyOS.

The Prisma schema and migrations live in `apps/api/prisma`; this package only
hosts the **generated client** (produced by `pnpm db:generate`, never committed)
and a `createPrismaClient` factory that wires the Prisma 7 `@prisma/adapter-pg`
driver adapter.

```ts
import { createPrismaClient, Prisma } from "@loyaltyos/db";

const prisma = createPrismaClient(); // uses DATABASE_URL
const owner = createPrismaClient({ connectionString: process.env.MIGRATION_DATABASE_URL });
```

The generated client is written to `src/generated/prisma` and is gitignored. Run
`pnpm db:generate` before typechecking, testing, or building (Turbo does this
automatically for packages that depend on `@loyaltyos/db`).
