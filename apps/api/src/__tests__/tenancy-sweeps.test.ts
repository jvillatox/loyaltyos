// Unit tests for the org-enumeration helpers in tenancy-sweeps.ts, exercising
// the "no silent empty list" and "legacy (NULL-organizationId) program" logic
// against a mocked `$queryRawUnsafe` surface rather than a real database. The
// real-RLS behavior lives in tenancy-sweeps.db.test.ts.
import { Prisma } from "@loyaltyos/db";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  forEachLegacyProgram,
  listLegacyProgramIds,
  listOrganizationIds,
} from "../lib/tenancy-sweeps.js";

interface OrgLookupDb {
  $queryRawUnsafe: <T = unknown>(query: string, ...values: unknown[]) => Promise<T>;
}

function undefinedFunctionError(): Prisma.PrismaClientKnownRequestError {
  // Prisma 7 + @prisma/adapter-pg nests the SQLSTATE in the driverAdapterError
  // cause, not in `meta.code` (the legacy Prisma 5 shape).
  return new Prisma.PrismaClientKnownRequestError("function does not exist", {
    code: "P2010",
    clientVersion: "7.10.1",
    meta: {
      driverAdapterError: {
        name: "DriverAdapterError",
        message: "function does not exist",
        cause: { originalCode: "42883", code: "42883", kind: "postgres" },
      },
    },
  });
}

// Builds a mock `$queryRawUnsafe` that dispatches on the query shape.
function makeDb(handlers: Record<string, (query: string) => unknown>): OrgLookupDb {
  const $queryRawUnsafe = vi.fn(async (query: string) => {
    for (const [needle, handler] of Object.entries(handlers)) {
      if (query.includes(needle)) return handler(query);
    }
    throw new Error(`unexpected query: ${query}`);
  });
  return { $queryRawUnsafe } as unknown as OrgLookupDb;
}

const LIST = "app_list_organization_ids";
const DISTINCT = "DISTINCT";
const COUNT = "app_count_programs";
const LIST_LEGACY = "app_list_legacy_program_ids";
const LEGACY_NULL = '"organizationId" IS NULL';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("listOrganizationIds", () => {
  it("returns ids from the SECURITY DEFINER function", async () => {
    const db = makeDb({
      [LIST]: () => [{ id: "org-1" }, { id: "org-2" }],
    });
    await expect(listOrganizationIds(db)).resolves.toEqual(["org-1", "org-2"]);
  });

  it("falls back to Program organizationIds only under off when the function is missing (42883)", async () => {
    vi.stubEnv("TENANCY_RLS", "off");
    const db = makeDb({
      [LIST]: () => {
        throw undefinedFunctionError();
      },
      [DISTINCT]: () => [{ id: "org-x" }],
    });
    await expect(listOrganizationIds(db)).resolves.toEqual(["org-x"]);
  });

  it("rethrows a non-42883 error even under off", async () => {
    vi.stubEnv("TENANCY_RLS", "off");
    const db = makeDb({
      [LIST]: () => {
        throw new Error("connection reset");
      },
    });
    await expect(listOrganizationIds(db)).rejects.toThrow("connection reset");
  });

  it("rethrows 42883 under audit (no fallback)", async () => {
    vi.stubEnv("TENANCY_RLS", "audit");
    const db = makeDb({
      [LIST]: () => {
        throw undefinedFunctionError();
      },
    });
    await expect(listOrganizationIds(db)).rejects.toThrow("function does not exist");
  });

  it("rethrows 42883 under enforce (no fallback)", async () => {
    vi.stubEnv("TENANCY_RLS", "enforce");
    const db = makeDb({
      [LIST]: () => {
        throw undefinedFunctionError();
      },
    });
    await expect(listOrganizationIds(db)).rejects.toThrow("function does not exist");
  });

  it("throws visibly when the org list is empty but programs exist", async () => {
    const db = makeDb({
      [LIST]: () => [],
      [COUNT]: () => [{ n: 3 }],
    });
    await expect(listOrganizationIds(db)).rejects.toThrow(/no organizations while programs exist/i);
  });

  it("returns an empty list when there are no programs", async () => {
    const db = makeDb({
      [LIST]: () => [],
      [COUNT]: () => [{ n: 0 }],
    });
    await expect(listOrganizationIds(db)).resolves.toEqual([]);
  });
});

describe("listLegacyProgramIds", () => {
  it("returns program ids from the SECURITY DEFINER function", async () => {
    const db = makeDb({
      [LIST_LEGACY]: () => [{ id: "p1" }, { id: "p2" }],
    });
    await expect(listLegacyProgramIds(db)).resolves.toEqual(["p1", "p2"]);
  });

  it("falls back to a direct query only under off when the function is missing (42883)", async () => {
    vi.stubEnv("TENANCY_RLS", "off");
    const db = makeDb({
      [LIST_LEGACY]: () => {
        throw undefinedFunctionError();
      },
      [LEGACY_NULL]: () => [{ id: "p9" }],
    });
    await expect(listLegacyProgramIds(db)).resolves.toEqual(["p9"]);
  });

  it("rethrows 42883 under enforce (no fallback)", async () => {
    vi.stubEnv("TENANCY_RLS", "enforce");
    const db = makeDb({
      [LIST_LEGACY]: () => {
        throw undefinedFunctionError();
      },
    });
    await expect(listLegacyProgramIds(db)).rejects.toThrow("function does not exist");
  });
});

describe("forEachLegacyProgram", () => {
  it("processes each NULL-org program under off and returns the count", async () => {
    vi.stubEnv("TENANCY_RLS", "off");
    const db = makeDb({
      [LIST_LEGACY]: () => [{ id: "p1" }, { id: "p2" }],
    });
    const seen: string[] = [];
    const summary = await forEachLegacyProgram(async (programId) => {
      seen.push(programId);
    }, db);

    expect(seen).toEqual(["p1", "p2"]);
    expect(summary).toEqual({ processed: 2 });
  });

  it("returns processed 0 when there are no legacy programs", async () => {
    vi.stubEnv("TENANCY_RLS", "off");
    const db = makeDb({
      [LIST_LEGACY]: () => [],
    });
    const fn = vi.fn();
    await expect(forEachLegacyProgram(fn, db)).resolves.toEqual({ processed: 0 });
    expect(fn).not.toHaveBeenCalled();
  });

  it("fails loudly under audit naming each programId", async () => {
    vi.stubEnv("TENANCY_RLS", "audit");
    const db = makeDb({
      [LIST_LEGACY]: () => [{ id: "p1" }, { id: "p2" }],
    });
    await expect(forEachLegacyProgram(async () => {}, db)).rejects.toThrow(
      /Refusing to sweep 2 program\(s\) without organizationId under TENANCY_RLS=audit: p1, p2/,
    );
  });

  it("fails loudly under enforce", async () => {
    vi.stubEnv("TENANCY_RLS", "enforce");
    const db = makeDb({
      [LIST_LEGACY]: () => [{ id: "p9" }],
    });
    await expect(forEachLegacyProgram(async () => {}, db)).rejects.toThrow(
      /TENANCY_RLS=enforce: p9/,
    );
  });
});
