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

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import { buildApp } from "../app.js";
import { adminLucia } from "../lib/auth/admin-lucia.js";
import { lucia } from "../lib/auth/lucia.js";

// Force English so the localized `message` field is deterministic across the
// Fastify upgrade (localization is our own code, but the byte-identical golden
// values must not depend on the request locale default).
const EN = { "accept-language": "en-US" };

// Golden security headers emitted by helmet. Recorded from a Fastify 4 +
// helmet 7 build; these are the values the Fastify 5 + helmet 8 upgrade must
// reproduce byte-for-byte.
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none';script-src 'self';style-src 'self' 'unsafe-inline';img-src 'self' data:;font-src 'self';connect-src 'self';form-action 'self';frame-ancestors 'none';base-uri 'self';object-src 'none';script-src-attr 'none';upgrade-insecure-requests",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "origin-agent-cluster": "?1",
  "referrer-policy": "strict-origin-when-cross-origin",
  "strict-transport-security": "max-age=31536000; includeSubDomains; preload",
  "x-content-type-options": "nosniff",
  "x-dns-prefetch-control": "off",
  "x-download-options": "noopen",
  "x-frame-options": "DENY",
  "x-permitted-cross-domain-policies": "none",
  "x-xss-protection": "0",
};

let app: FastifyInstance;

// helmet 8 reorders CSP directives; the order is semantically irrelevant, so
// compare the header as a set of directives (split on ";", trimmed) while
// asserting each directive's exact value, order-independent.
function cspDirectives(header: string): string[] {
  return header
    .split(";")
    .map((directive) => directive.trim())
    .filter(Boolean)
    .sort();
}

function expectSecurityHeaders(res: LightMyRequestResponse): void {
  for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
    if (header === "content-security-policy") {
      expect(cspDirectives(res.headers[header] as string), header).toEqual(cspDirectives(value));
    } else {
      expect(res.headers[header], header).toBe(value);
    }
  }
}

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

  // Throwaway route that always 500s, registered before the first inject
  // (Fastify locks routes once the instance has been readied). The `/auth/`
  // prefix keeps it clear of the auth + route-policy hooks.
  app.post("/api/v1/auth/__boom", async () => {
    throw new Error("boom");
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("security headers", () => {
  it("emits the full helmet header set on a plain GET", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz", headers: EN });
    expect(res.statusCode).toBe(200);
    expectSecurityHeaders(res);
  });
});

describe("error responses preserve security headers and exact body", () => {
  it("401 — authenticated route without credentials", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: EN });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({
      error: { code: "UNAUTHORIZED", message: "Unauthorized" },
    });
    expectSecurityHeaders(res);
  });

  it("403 — SERVER API key cannot reach an admin route", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/campaigns",
      headers: { ...EN, "x-api-key": "test-key" },
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      error: { code: "FORBIDDEN", message: "Forbidden" },
    });
    expectSecurityHeaders(res);
  });

  it("404 — a missing resource maps to a domain NOT_FOUND", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/rewards/rw-1/redeem",
      headers: { ...EN, "x-api-key": "test-key" },
      payload: { rewardId: "rw-1", memberId: "mem-1", idempotencyKey: "idem-1" },
    });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toEqual({
      error: { code: "NOT_FOUND", message: "Not found" },
    });
    expectSecurityHeaders(res);
  });

  it("400 — Zod validation failure", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/magic-link",
      headers: EN,
      payload: { email: "not-an-email" },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed",
        details: [
          {
            validation: "email",
            code: "invalid_string",
            message: "Invalid email",
            path: ["email"],
          },
        ],
      },
    });
    expectSecurityHeaders(res);
  });

  it("500 — an unhandled error becomes INTERNAL_ERROR", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/__boom", headers: EN });
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body)).toEqual({
      error: { code: "INTERNAL_ERROR", message: "Internal error" },
    });
    expectSecurityHeaders(res);
  });

  it("unmatched route — auth intercepts before Fastify's 404 (returns 401)", async () => {
    // Documented pre-existing behavior: the auth preHandler runs for unmatched
    // routes (routeOptions.url is undefined) and throws a missing-credential
    // 401 before Fastify's default 404 handler can respond.
    const res = await app.inject({ method: "GET", url: "/api/v1/nonexistent-xyz", headers: EN });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({
      error: { code: "REQUEST_ERROR", message: "Request error" },
    });
    expectSecurityHeaders(res);
  });
});

describe("session cookie flags", () => {
  it("member session cookie carries the full flag set", () => {
    expect(lucia.createSessionCookie("test-session-id").serialize()).toBe(
      "loyaltyos_session=test-session-id; HttpOnly; Max-Age=2592000; Path=/; SameSite=Strict",
    );
  });

  it("admin session cookie carries the full flag set", () => {
    expect(adminLucia.createSessionCookie("test-admin-session-id").serialize()).toBe(
      "loyaltyos_admin_session=test-admin-session-id; HttpOnly; Max-Age=28800; Path=/; SameSite=Lax",
    );
  });
});
