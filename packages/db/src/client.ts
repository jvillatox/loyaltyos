import { availableParallelism } from "node:os";
import { resolve } from "node:path";

import { PrismaPg } from "@prisma/adapter-pg";
import type { PoolConfig } from "pg";
import { parse } from "pg-connection-string";

import { PrismaClient } from "./generated/prisma/client.js";

export interface CreatePrismaClientOptions {
  connectionString?: string;
  log?: ("query" | "info" | "warn" | "error")[];
}

// Prisma 5 pool defaults, reproduced for the driver adapter so existing
// connection URLs keep their behavior (see CHANGELOG upgrade notes):
// - connection_limit: num_cpus * 2 + 1 (default)
// - pool_timeout: 10 seconds (default); 0 disables the wait
// - idle timeout: 10 seconds (pg has no URL parameter for this)
const DEFAULT_POOL_TIMEOUT_SECONDS = 10;
const DEFAULT_IDLE_TIMEOUT_MILLIS = 10_000;

const ENV_CANDIDATES = [".env", "apps/api/.env"];

// Prisma 7 no longer auto-loads .env. Node's built-in loader handles quoted
// values and end-of-line comments and never overrides variables already in the
// environment — the same behavior Prisma 5's `url = env("DATABASE_URL")` gave.
export function loadDotEnv(candidates: readonly string[] = ENV_CANDIDATES): void {
  for (const path of candidates) {
    try {
      process.loadEnvFile(resolve(path));
    } catch {
      // file doesn't exist — fine
    }
  }
}

loadDotEnv();

function queryParam(parsed: ReturnType<typeof parse>, key: string): string | undefined {
  const value = parsed[key];
  return typeof value === "string" ? value : undefined;
}

function defaultPoolSize(): number {
  return availableParallelism() * 2 + 1;
}

function resolveMax(parsed: ReturnType<typeof parse>): number {
  const raw = queryParam(parsed, "connection_limit");
  if (raw !== undefined && raw !== "") {
    const value = Number(raw);
    if (Number.isInteger(value) && value > 0) {
      return value;
    }
  }
  return defaultPoolSize();
}

function resolveConnectionTimeoutMillis(parsed: ReturnType<typeof parse>): number {
  const raw = queryParam(parsed, "pool_timeout");
  if (raw !== undefined && raw !== "") {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
  }
  return DEFAULT_POOL_TIMEOUT_SECONDS * 1000;
}

// `parse(..., { useLibpqCompat: true })` already maps `sslmode` with libpq
// semantics, which is what Prisma 5 used (require/prefer = SSL without
// certificate verification). pg's own default parser would treat `require` as
// `verify-full` and break RDS / Cloud SQL, so we must not let pg re-parse the
// connection string. `sslaccept` is a Prisma-specific extra that pg does not
// understand, so it is applied here.
function resolveSsl(parsed: ReturnType<typeof parse>): PoolConfig["ssl"] {
  const ssl = parsed.ssl;
  if (ssl === undefined || typeof ssl === "string" || typeof ssl === "boolean") {
    return ssl as PoolConfig["ssl"];
  }

  const sslaccept = queryParam(parsed, "sslaccept");
  if (sslaccept === "accept_invalid_certs") {
    return { ...ssl, rejectUnauthorized: false } as PoolConfig["ssl"];
  }
  if (sslaccept === "strict") {
    return { ...ssl, rejectUnauthorized: true } as PoolConfig["ssl"];
  }
  return ssl as PoolConfig["ssl"];
}

// Prisma 7 requires a driver adapter; the connection string no longer lives in
// the schema. `connectionString` defaults to DATABASE_URL and can be overridden
// with MIGRATION_DATABASE_URL for owner-role scripts (seed, tenancy-provision,
// backfills).
//
// The connection string is decomposed into a full pg pool config (no
// `connectionString` field) so that the libpq-compatible SSL mapping above is
// preserved — pg would otherwise re-parse the string and lose it.
export function createPrismaClient(options: CreatePrismaClientOptions = {}) {
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set; cannot create a Prisma client");
  }

  const parsed = parse(connectionString, { useLibpqCompat: true });

  const poolConfig: PoolConfig = {
    host: parsed.host ?? undefined,
    port: parsed.port ? Number(parsed.port) : undefined,
    user: parsed.user,
    password: parsed.password,
    database: parsed.database ?? undefined,
    ssl: resolveSsl(parsed),
    max: resolveMax(parsed),
    connectionTimeoutMillis: resolveConnectionTimeoutMillis(parsed),
    idleTimeoutMillis: DEFAULT_IDLE_TIMEOUT_MILLIS,
  };

  const adapter = new PrismaPg(poolConfig);
  return new PrismaClient({ adapter, log: options.log });
}
