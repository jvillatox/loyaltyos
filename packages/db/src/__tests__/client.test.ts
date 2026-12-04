import { afterEach, describe, expect, it, vi } from "vitest";

// Capture the adapter construction without spinning up a live Postgres
// connection: `createPrismaClient` only stores the adapter, it does not connect
// until the first query.
const { PrismaPgMock } = vi.hoisted(() => ({
  PrismaPgMock: vi.fn(({ connectionString }: { connectionString: string }) => ({
    provider: "postgres",
    adapterName: "mock-pg",
    connectionString,
  })),
}));

vi.mock("@prisma/adapter-pg", () => ({
  PrismaPg: PrismaPgMock,
}));

import { createPrismaClient, PrismaClient } from "../index.js";

const CONNECTION_STRING = "postgresql://app:secret@localhost:5432/loyaltyos";

describe("createPrismaClient", () => {
  afterEach(() => {
    PrismaPgMock.mockClear();
  });

  it("wires the pg adapter with the supplied connection string", () => {
    const client = createPrismaClient({ connectionString: CONNECTION_STRING });

    expect(PrismaPgMock).toHaveBeenCalledTimes(1);
    expect(PrismaPgMock).toHaveBeenCalledWith({ connectionString: CONNECTION_STRING });
    // `instanceof` is unreliable for Prisma 7 clients (they are Proxy-wrapped),
    // so assert the client surface instead of deep-inspecting the instance.
    expect(typeof client.$connect).toBe("function");
    expect(typeof client.$disconnect).toBe("function");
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
