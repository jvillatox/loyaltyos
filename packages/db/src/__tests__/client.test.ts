import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// Capture the adapter construction without spinning up a live Postgres
// connection: `createPrismaClient` only stores the adapter, it does not connect
// until the first query.
const { PrismaPgMock, getCapturedConfig, getCapturedOptions } = vi.hoisted(() => {
  let captured: unknown;
  let capturedOptions: unknown;
  const PrismaPgMock = vi.fn((config: unknown, options: unknown) => {
    captured = config;
    capturedOptions = options;
    return {
      provider: "postgres",
      adapterName: "mock-pg",
      config,
      options,
    };
  });
  return {
    PrismaPgMock,
    getCapturedConfig: () => captured,
    getCapturedOptions: () => capturedOptions,
  };
});

vi.mock("@prisma/adapter-pg", () => ({
  PrismaPg: PrismaPgMock,
}));

import { createPrismaClient, loadDotEnv, PrismaClient } from "../index.js";

const CONNECTION_STRING = "postgresql://app:secret@localhost:5432/loyaltyos";

function lastPoolConfig(): Record<string, unknown> {
  expect(PrismaPgMock).toHaveBeenCalledTimes(1);
  return getCapturedConfig() as Record<string, unknown>;
}

describe("createPrismaClient", () => {
  afterEach(() => {
    PrismaPgMock.mockClear();
  });

  it("wires the pg adapter with the decomposed connection config", () => {
    const client = createPrismaClient({ connectionString: CONNECTION_STRING });

    const config = lastPoolConfig();
    expect(config.host).toBe("localhost");
    expect(config.port).toBe(5432);
    expect(config.user).toBe("app");
    expect(config.password).toBe("secret");
    expect(config.database).toBe("loyaltyos");
    // The connection string must not be re-parsed by pg (which would map
    // sslmode=require to verify-full), so it is decomposed into explicit fields.
    expect(config.connectionString).toBeUndefined();

    // `instanceof` is unreliable for Prisma 7 clients (they are Proxy-wrapped),
    // so assert the client surface instead of deep-inspecting the instance.
    expect(typeof client.$connect).toBe("function");
    expect(typeof client.$disconnect).toBe("function");
  });

  it("defaults the pool size to num_cpus * 2 + 1", () => {
    createPrismaClient({ connectionString: CONNECTION_STRING });

    expect(lastPoolConfig().max).toBe(availableParallelism() * 2 + 1);
  });

  it("respects connection_limit from the URL", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?connection_limit=7`,
    });

    expect(lastPoolConfig().max).toBe(7);
  });

  it("defaults the pool acquire timeout to 10 s (Prisma 5 pool_timeout)", () => {
    createPrismaClient({ connectionString: CONNECTION_STRING });

    expect(lastPoolConfig().connectionTimeoutMillis).toBe(10_000);
  });

  it("respects pool_timeout (seconds) from the URL", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?pool_timeout=15`,
    });

    expect(lastPoolConfig().connectionTimeoutMillis).toBe(15_000);
  });

  it("treats pool_timeout=0 as no timeout", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?pool_timeout=0`,
    });

    expect(lastPoolConfig().connectionTimeoutMillis).toBe(0);
  });

  it("sets an idle timeout so idle pooled connections are reaped", () => {
    createPrismaClient({ connectionString: CONNECTION_STRING });

    expect(lastPoolConfig().idleTimeoutMillis).toBe(10_000);
  });

  it("maps sslmode=require to SSL without certificate verification (RDS/Cloud SQL)", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?sslmode=require`,
    });

    expect(lastPoolConfig().ssl).toEqual({ rejectUnauthorized: false });
  });

  it("maps sslmode=disable to no SSL", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?sslmode=disable`,
    });

    expect(lastPoolConfig().ssl).toBe(false);
  });

  it("maps sslmode=prefer to SSL without certificate verification", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?sslmode=prefer`,
    });

    expect(lastPoolConfig().ssl).toEqual({ rejectUnauthorized: false });
  });

  it("leaves sslmode=verify-full as full verification", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?sslmode=verify-full`,
    });

    // No rejectUnauthorized override → pg defaults to full verification.
    expect(lastPoolConfig().ssl).toEqual({});
  });

  it("applies sslaccept=strict as full certificate verification", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?sslmode=require&sslaccept=strict`,
    });

    expect(lastPoolConfig().ssl).toEqual({ rejectUnauthorized: true });
  });

  it("applies sslaccept=accept_invalid_certs as no verification", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?sslmode=require&sslaccept=accept_invalid_certs`,
    });

    expect(lastPoolConfig().ssl).toEqual({ rejectUnauthorized: false });
  });

  it("decouples connect_timeout (5 s default) from pool_timeout via a custom client", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?connect_timeout=3&pool_timeout=15`,
    });

    const config = lastPoolConfig();
    // The pool-level knob stays `pool_timeout` (acquire timeout)…
    expect(config.connectionTimeoutMillis).toBe(15_000);
    expect(typeof config.Client).toBe("function");

    // …while the custom client pins the per-connection connect timeout to
    // `connect_timeout`, independent of the acquire timeout above.
    const ClientClass = config.Client as new (c?: Record<string, unknown>) => {
      _connectionTimeoutMillis: number;
    };
    const client = new ClientClass({ connectionTimeoutMillis: 15_000 });
    expect(client._connectionTimeoutMillis).toBe(3_000);
  });

  it("maps schema to a quoted search_path in options", () => {
    createPrismaClient({ connectionString: `${CONNECTION_STRING}?schema=otro` });

    expect(lastPoolConfig().options).toBe('-c search_path="otro"');
  });

  it("passes schema to the adapter so Prisma qualifies table names", () => {
    createPrismaClient({ connectionString: `${CONNECTION_STRING}?schema=otro` });

    expect(getCapturedOptions()).toEqual({ schema: "otro" });
  });

  it("omits the adapter schema option when no schema is given", () => {
    createPrismaClient({ connectionString: CONNECTION_STRING });

    expect(getCapturedOptions()).toBeUndefined();
  });

  it("quotes a comma-separated schema list in search_path", () => {
    createPrismaClient({ connectionString: `${CONNECTION_STRING}?schema=public,otro` });

    expect(lastPoolConfig().options).toBe('-c search_path="public","otro"');
  });

  it("appends search_path after user-supplied options", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?options=-c%20statement_timeout%3D1000&schema=otro`,
    });

    expect(lastPoolConfig().options).toBe('-c statement_timeout=1000 -c search_path="otro"');
  });

  it("passes application_name through to the connection", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?application_name=myapp`,
    });

    expect(lastPoolConfig().application_name).toBe("myapp");
  });

  it("passes statement_timeout through as a number (milliseconds)", () => {
    createPrismaClient({
      connectionString: `${CONNECTION_STRING}?statement_timeout=5000`,
    });

    expect(lastPoolConfig().statement_timeout).toBe(5000);
  });

  it("treats a host starting with / as a unix socket path (Cloud SQL)", () => {
    createPrismaClient({
      connectionString: "postgresql://app:secret@/loyaltyos?host=/cloudsql/proj:region:inst",
    });

    const config = lastPoolConfig();
    expect(config.host).toBe("/cloudsql/proj:region:inst");
    expect(config.port).toBeUndefined();
  });

  it("warns about unsupported parameters without leaking their values", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      createPrismaClient({
        connectionString: `${CONNECTION_STRING}?secret_password=hunter2secret&unknown_param=1`,
      });

      const messages = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(messages).toContain("secret_password");
      expect(messages).toContain("unknown_param");
      expect(messages).not.toContain("hunter2secret");
    } finally {
      warn.mockRestore();
    }
  });

  it("warns with a PgBouncer hint for pgbouncer=true", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      createPrismaClient({ connectionString: `${CONNECTION_STRING}?pgbouncer=true` });

      const messages = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(messages).toContain("pgbouncer");
      expect(messages).toContain("transaction mode");
    } finally {
      warn.mockRestore();
    }
  });

  it("warns with a hint for sslidentity/sslca/sslpassword", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      createPrismaClient({
        connectionString: `${CONNECTION_STRING}?sslidentity=/x.pem&sslca=/ca.pem&sslpassword=pw`,
      });

      const messages = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(messages).toContain("sslidentity");
      expect(messages).toContain("sslca");
      expect(messages).toContain("sslpassword");
      expect(messages).toContain("sslcert/sslkey/sslrootcert");
    } finally {
      warn.mockRestore();
    }
  });

  it("throws when neither a connection string nor DATABASE_URL is set", () => {
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      expect(() => createPrismaClient()).toThrow(/DATABASE_URL is not set/);
    } finally {
      if (previous !== undefined) process.env.DATABASE_URL = previous;
    }
  });

  it("re-exports the generated Prisma client surface", () => {
    expect(typeof PrismaClient).toBe("function");
    expect(typeof PrismaClient.prototype.$disconnect).toBe("function");
  });
});

describe("loadDotEnv", () => {
  it("parses quoted values and end-of-line comments", () => {
    const dir = mkdtempSync(join(tmpdir(), "loyaltyos-dotenv-"));
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      writeFileSync(
        join(dir, ".env"),
        [
          "# a comment line",
          'DATABASE_URL="postgresql://app:secret@db.example.com:5432/loyaltyos"',
          "POOL_URL=postgresql://app:secret@db.example.com:5432/other # trailing comment",
          "",
        ].join("\n"),
      );

      loadDotEnv([join(dir, ".env")]);

      expect(process.env.DATABASE_URL).toBe(
        "postgresql://app:secret@db.example.com:5432/loyaltyos",
      );
      expect(process.env.POOL_URL).toBe("postgresql://app:secret@db.example.com:5432/other");
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
      delete process.env.POOL_URL;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
