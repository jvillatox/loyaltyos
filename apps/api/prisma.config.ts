import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "prisma/config";

// Prisma 7 no longer auto-loads .env. Node's built-in loader handles quoted
// values and end-of-line comments and never overrides already-set variables, so
// local CLI commands (`prisma migrate dev`, `db:seed`, ...) see DATABASE_URL
// without exporting it.
for (const path of [resolve(".env"), resolve("apps/api/.env")]) {
  try {
    process.loadEnvFile(path);
  } catch {
    // file doesn't exist — fine
  }
}

const here = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  schema: resolve(here, "prisma/schema.prisma"),
  migrations: {
    path: resolve(here, "prisma/migrations"),
  },
  datasource: {
    url: process.env.DATABASE_URL,
    // Only `prisma migrate dev` and `migrate diff --from-migrations` need a
    // shadow database (Prisma 7 no longer takes `--shadow-database-url`). CI sets
    // this for the drift check; leave it unset elsewhere.
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL,
  },
});
