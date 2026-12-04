import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "prisma/config";

// Prisma 7 no longer auto-loads .env. Load it manually so local CLI commands
// (`prisma migrate dev`, `db:seed`, etc.) see DATABASE_URL without exporting it.
for (const path of [resolve(".env"), resolve("apps/api/.env")]) {
  try {
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0 && !line.startsWith("#")) {
        const key = line.slice(0, eq).trim();
        const value = line.slice(eq + 1).trim();
        if (key && value && !process.env[key]) process.env[key] = value;
      }
    }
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
  },
});
