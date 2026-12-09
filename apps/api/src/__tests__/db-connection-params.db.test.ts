// Verifies `createPrismaClient` honors the connection-URL parameters Prisma 5
// accepted: `schema` (search_path), `application_name`, and `options`. Runs only
// when TEST_DATABASE_URL is set. It builds a scratch database, migrates with
// `?schema=otro` (the schema engine still creates tables in `otro`, the exact
// divergence this PR closes), then proves the client resolves the same schema
// and that `application_name` reaches the connection.
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createPrismaClient, type PrismaClient } from "@loyaltyos/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (process.env.CI === "true" && !databaseUrl) {
  throw new Error(
    "TEST_DATABASE_URL is required in CI (connection-param tests must not be skipped)",
  );
}

const SCRATCH_DB = "loyaltyos_test_connparams";
const SCHEMA = "otro";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..", "..", "..");
const configPath = join(repoRoot, "apps", "api", "prisma.config.ts");
const prismaBin = join(repoRoot, "apps", "api", "node_modules", ".bin", "prisma");

function scratchUrl(): string {
  const url = new URL(databaseUrl!);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
}

function schemaUrl(): string {
  return `${scratchUrl()}?schema=${SCHEMA}`;
}

describe.skipIf(!databaseUrl)("connection URL parameters (PostgreSQL)", () => {
  const programId = `prog_conn_${Date.now()}`;

  beforeAll(async () => {
    const admin = createPrismaClient({ connectionString: databaseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${SCRATCH_DB}"`);
    await admin.$disconnect();

    // Prisma's schema engine honors `?schema=` for search_path but does not
    // create the schema, so create it explicitly before migrating.
    const scratch = createPrismaClient({ connectionString: scratchUrl() });
    await scratch.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`);
    await scratch.$disconnect();

    execSync(`"${prismaBin}" migrate deploy --config "${configPath}"`, {
      env: { ...process.env, DATABASE_URL: schemaUrl() },
      stdio: "pipe",
    });
  }, 60_000);

  afterAll(async () => {
    const admin = createPrismaClient({ connectionString: databaseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
    await admin.$disconnect();
  }, 30_000);

  it("migrates into the schema and the client reads/writes the same schema", async () => {
    // The schema engine put the tables in `otro`, not `public`.
    const scratch = createPrismaClient({ connectionString: scratchUrl() });
    const tables = await scratch.$queryRawUnsafe<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1`,
      SCHEMA,
    );
    expect(tables.map((t) => t.table_name)).toContain("PointAccount");
    await scratch.$disconnect();

    // A client built from the same `?schema=otro` URL must resolve those tables.
    // If search_path were not honored, the INSERT would fail with
    // `relation "Program" does not exist` (the table is in `otro`, not public).
    const client = createPrismaClient({ connectionString: schemaUrl() });
    await client.program.create({ data: { id: programId, name: "Conn" } });
    const read = await client.program.findUnique({ where: { id: programId } });
    expect(read?.name).toBe("Conn");
    await client.$disconnect();
  });

  it("passes application_name through to the connection", async () => {
    const client = createPrismaClient({
      connectionString: `${schemaUrl()}&application_name=myapp`,
    });

    const rows = await client.$queryRawUnsafe<{ application_name: string }[]>(
      `SELECT application_name FROM pg_stat_activity WHERE pid = pg_backend_pid()`,
    );
    expect(rows[0]?.application_name).toBe("myapp");
    await client.$disconnect();
  });

  it("sets search_path via options so the schema is resolved", async () => {
    const client = createPrismaClient({ connectionString: schemaUrl() });

    const rows = await client.$queryRawUnsafe<{ search_path: string }[]>(`SHOW search_path`);
    expect(rows[0]?.search_path).toContain(SCHEMA);
    await client.$disconnect();
  });
});
