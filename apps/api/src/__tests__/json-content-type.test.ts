import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/notifications-setup.js", () => ({
  notificationsService: {
    sendTrigger: vi.fn().mockResolvedValue(undefined),
  },
}));

const mockPrisma = vi.hoisted(() => ({
  member: { findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  magicLinkToken: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
  session: {
    create: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
  },
  adminSession: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn(), delete: vi.fn() },
  apiKey: { findUnique: vi.fn(), update: vi.fn() },
  pointRule: { findMany: vi.fn() },
  program: { findUnique: vi.fn() },
  personalAccessToken: { findUnique: vi.fn(), update: vi.fn() },
  memberSessionToken: { findUnique: vi.fn() },
  organizationMembership: { findUnique: vi.fn() },
  user: { findUnique: vi.fn() },
  reward: { findFirst: vi.fn() },
}));

vi.mock("../db.js", () => ({ prisma: mockPrisma }));

import type { FastifyInstance } from "fastify";

import { buildApp } from "../app.js";

// Fastify 5 rejects a bodyless request that declares `Content-Type:
// application/json` (FST_ERR_CTP_EMPTY_JSON_BODY); Fastify 4 accepted it. This
// reference pins the Fastify 4 behavior the server restores, and that invalid
// JSON and prototype pollution still 400 through the default JSON parser.
const JSON_HEADERS = { "content-type": "application/json" };

let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  mockPrisma.pointRule.findMany.mockResolvedValue([]);
  mockPrisma.apiKey.findUnique.mockResolvedValue({
    id: "key-1",
    programId: "prog_dev",
    keyHash: "test-key",
    scope: "SERVER",
    isActive: true,
    name: "Test Key",
    expiresAt: null,
    lastUsedAt: null,
    previousKeyHash: null,
    previousKeyExpiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  mockPrisma.apiKey.update.mockResolvedValue({});
  mockPrisma.reward.findFirst.mockResolvedValue(null);
  app = await buildApp({ logger: false });

  // Test-only route that reports whether a body was parsed. The `/auth/` prefix
  // keeps it clear of the auth + route-policy hooks.
  const echo = async (req: { body: unknown }) => ({ hasBody: req.body !== undefined });
  app.post("/api/v1/auth/__json-echo", echo);
  app.delete("/api/v1/auth/__json-echo", echo);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("bodyless request with Content-Type: application/json", () => {
  it.each(["POST", "DELETE"])("%s treats an empty body as no body (Fastify 4)", async (method) => {
    const res = await app.inject({
      method,
      url: "/api/v1/auth/__json-echo",
      headers: JSON_HEADERS,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ hasBody: false });
  });
});

describe("invalid JSON and prototype pollution still 400", () => {
  it("invalid JSON body is rejected with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/__json-echo",
      headers: JSON_HEADERS,
      payload: "{not valid json",
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({
      error: {
        code: "FST_ERR_CTP_INVALID_JSON_BODY",
        message: "FST_ERR_CTP_INVALID_JSON_BODY",
      },
    });
  });

  it("prototype pollution is rejected with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/__json-echo",
      headers: JSON_HEADERS,
      payload: '{"__proto__": {"polluted": true}}',
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({
      error: {
        code: "FST_ERR_CTP_INVALID_JSON_BODY",
        message: "FST_ERR_CTP_INVALID_JSON_BODY",
      },
    });
  });
});
