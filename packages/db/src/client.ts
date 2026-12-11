import { availableParallelism } from "node:os";
import { resolve } from "node:path";

import { PrismaPg } from "@prisma/adapter-pg";
import type { ClientConfig, PoolConfig } from "pg";
import { Client } from "pg";
import { parse } from "pg-connection-string";

import { PrismaClient } from "./generated/prisma/client.js";

export interface CreatePrismaClientOptions {
  connectionString?: string;
  log?: ("query" | "info" | "warn" | "error")[];
  // Overrides the pool `max` (otherwise derived from the `connection_limit` URL
  // parameter or the Prisma-5 default). Used by background workers so their pool
  // does not compete with the API's connection budget.
  poolSize?: number;
}

// Prisma 5 pool defaults, reproduced for the driver adapter so existing
// connection URLs keep their behavior (see CHANGELOG upgrade notes):
// - connection_limit: num_cpus * 2 + 1 (default)
// - connect_timeout: 5 seconds (default) — time to open a new connection
// - pool_timeout: 10 seconds (default); 0 disables the wait
// - idle timeout: 10 seconds (pg has no URL parameter for this)
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 5;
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

// pg's pool has a single `connectionTimeoutMillis` knob that doubles as both the
// acquire timeout (waiting for a free connection) and the connect timeout
// (opening a new socket). Prisma 5 kept these separate (`pool_timeout` vs
// `connect_timeout`), so they are decoupled: the pool-level knob is left for
// `pool_timeout`, and a custom Client subclass (below) pins the per-connection
// connect timeout.
function resolvePoolTimeoutMillis(parsed: ReturnType<typeof parse>): number {
  const raw = queryParam(parsed, "pool_timeout");
  if (raw !== undefined && raw !== "") {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
  }
  return DEFAULT_POOL_TIMEOUT_SECONDS * 1000;
}

function resolveConnectTimeoutMillis(parsed: ReturnType<typeof parse>): number {
  const raw = queryParam(parsed, "connect_timeout");
  if (raw !== undefined && raw !== "") {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
  }
  return DEFAULT_CONNECT_TIMEOUT_SECONDS * 1000;
}

function createConnectTimeoutClient(
  connectTimeoutMillis: number,
): NonNullable<PoolConfig["Client"]> {
  return class LoyaltyOsClient extends Client {
    constructor(config?: ClientConfig) {
      // pg-pool hides `password` (non-enumerable) so it does not leak into stack
      // traces; a plain spread would drop it and break SCRAM auth. Re-attach it
      // explicitly while pinning the per-connection connect timeout.
      super({
        ...config,
        password: config?.password,
        connectionTimeoutMillis: connectTimeoutMillis,
      });
    }
  };
}

function resolveStatementTimeout(parsed: ReturnType<typeof parse>): number | undefined {
  const raw = queryParam(parsed, "statement_timeout");
  if (raw !== undefined && raw !== "") {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return undefined;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

// A Prisma 5 `schema` value may be a comma-separated list of schemas; each part
// is quoted so search_path survives identifiers that need escaping.
function searchPathToken(schema: string): string {
  return schema
    .split(",")
    .map((part) => quoteIdentifier(part.trim()))
    .join(",");
}

// `options` carries libpq startup options (e.g. `-c search_path=...`). The
// `schema` parameter is folded into it the same way Prisma 5 did: as
// `search_path`, appended after any user-supplied options so it wins.
function resolveOptions(parsed: ReturnType<typeof parse>): string | undefined {
  const parts: string[] = [];
  const options = queryParam(parsed, "options");
  if (options !== undefined && options !== "") {
    parts.push(options);
  }
  const schema = queryParam(parsed, "schema");
  if (schema !== undefined && schema !== "") {
    parts.push(`-c search_path=${searchPathToken(schema)}`);
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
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

// Connection fields that `parse` always emits (never query-string parameters).
const CONNECTION_FIELDS = new Set(["user", "password", "host", "port", "database", "ssl"]);

// Query-string parameters that the mapping above consumes.
const SUPPORTED_QUERY_PARAMS = new Set([
  "schema",
  "connect_timeout",
  "pool_timeout",
  "connection_limit",
  "options",
  "application_name",
  "statement_timeout",
  "sslmode",
  "sslcert",
  "sslkey",
  "sslrootcert",
  "sslaccept",
]);

const UNSUPPORTED_PARAM_HINTS: Record<string, string> = {
  pgbouncer:
    "the driver adapter uses unnamed prepared statements and works with PgBouncer in transaction mode without it",
  socket_timeout: "pg has no per-socket timeout; remove it",
  sslidentity: "use sslcert/sslkey/sslrootcert instead",
  sslca: "use sslrootcert instead",
  sslpassword: "use sslkey instead (encrypted client keys are not supported)",
};

// Prisma 5 honored every parameter it accepted, so a parameter that now has no
// pg equivalent must be surfaced at startup rather than dropped silently — an
// operator must not discover a broken search_path (or similar) only after a
// migration. Only the parameter NAME is printed, never its value (no secrets).
function warnUnsupportedParams(parsed: ReturnType<typeof parse>): void {
  for (const key of Object.keys(parsed)) {
    if (CONNECTION_FIELDS.has(key) || SUPPORTED_QUERY_PARAMS.has(key)) {
      continue;
    }
    const hint = UNSUPPORTED_PARAM_HINTS[key];
    console.warn(
      `[loyaltyos] connection URL parameter "${key}" is not supported by the Prisma 7 driver adapter` +
        (hint ? `: ${hint}` : " and has no pg equivalent; it is ignored."),
    );
  }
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

  warnUnsupportedParams(parsed);

  const poolConfig: PoolConfig = {
    host: parsed.host ?? undefined,
    port: parsed.port ? Number(parsed.port) : undefined,
    user: parsed.user,
    password: parsed.password,
    database: parsed.database ?? undefined,
    ssl: resolveSsl(parsed),
    max: options.poolSize ?? resolveMax(parsed),
    connectionTimeoutMillis: resolvePoolTimeoutMillis(parsed),
    idleTimeoutMillis: DEFAULT_IDLE_TIMEOUT_MILLIS,
    application_name: queryParam(parsed, "application_name"),
    options: resolveOptions(parsed),
    statement_timeout: resolveStatementTimeout(parsed),
    Client: createConnectTimeoutClient(resolveConnectTimeoutMillis(parsed)),
  };

  // The `schema` parameter does double duty, exactly as in Prisma 5: it becomes
  // the search_path (via `options` above, for raw SQL) AND the schema Prisma
  // qualifies generated table names with (the adapter's `schema` option). The
  // latter is what stops Prisma 7 from defaulting to `public`.
  const schema = queryParam(parsed, "schema");
  const adapter = new PrismaPg(poolConfig, schema ? { schema } : undefined);
  return new PrismaClient({ adapter, log: options.log });
}
