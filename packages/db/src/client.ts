import { PrismaPg } from "@prisma/adapter-pg";
import { readFileSync } from "fs";
import { resolve } from "path";

import { PrismaClient } from "./generated/prisma/client.js";

export interface CreatePrismaClientOptions {
  connectionString?: string;
  log?: ("query" | "info" | "warn" | "error")[];
}

// Prisma 7 no longer auto-loads .env. Load it here so the default
// `connectionString` (DATABASE_URL) resolves for the CLI scripts and seed that
// previously relied on the schema's `url = env("DATABASE_URL")`.
function loadDotEnv(): void {
  const candidates = [resolve(".env"), resolve("apps/api/.env")];
  for (const path of candidates) {
    try {
      const content = readFileSync(path, "utf-8");
      for (const line of content.split("\n")) {
        const eq = line.indexOf("=");
        if (eq > 0 && !line.startsWith("#")) {
          const key = line.slice(0, eq).trim();
          const value = line.slice(eq + 1).trim();
          if (key && value && !process.env[key]) {
            process.env[key] = value;
          }
        }
      }
    } catch {
      // file doesn't exist — fine
    }
  }
}

loadDotEnv();

// Prisma 7 requires a driver adapter; the connection string no longer lives in
// the schema. `connectionString` defaults to DATABASE_URL and can be overridden
// with MIGRATION_DATABASE_URL for owner-role scripts (seed, tenancy-provision,
// backfills).
export function createPrismaClient(options: CreatePrismaClientOptions = {}) {
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set; cannot create a Prisma client");
  }
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({ adapter, log: options.log });
}
