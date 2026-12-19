import { createHash } from "node:crypto";

import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { errorHandler } from "../lib/error-handler.js";
import { MEMBER_TOKEN_PREFIX } from "../lib/member-session-token.js";
import { PAT_PREFIX } from "../lib/personal-access-token.js";
import { buildRateLimitKey } from "../lib/rate-limit-key.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

// Minimal request shape — `buildRateLimitKey` only reads `headers` and `ip`.
function req(headers: Record<string, string>, ip = "1.2.3.4") {
  return { headers, ip } as unknown as Parameters<typeof buildRateLimitKey>[0];
}

describe("buildRateLimitKey", () => {
  it("hashes the X-API-Key header", () => {
    expect(buildRateLimitKey(req({ "x-api-key": "loak_secret" }))).toBe(sha256("loak_secret"));
  });

  it("hashes a personal access token bearer", () => {
    const token = `${PAT_PREFIX}abc123`;
    expect(buildRateLimitKey(req({ authorization: `Bearer ${token}` }))).toBe(sha256(token));
  });

  it("hashes a member session token bearer", () => {
    const token = `${MEMBER_TOKEN_PREFIX}abc123`;
    expect(buildRateLimitKey(req({ authorization: `Bearer ${token}` }))).toBe(sha256(token));
  });

  it("falls back to req.ip when no credential is present", () => {
    expect(buildRateLimitKey(req({}))).toBe("1.2.3.4");
  });

  it("falls back to req.ip for an unrecognized bearer scheme", () => {
    expect(buildRateLimitKey(req({ authorization: "Bearer unrelated_token" }))).toBe("1.2.3.4");
  });
});

describe("rate limit integration", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    await app.register(rateLimit, {
      max: 2,
      timeWindow: "1 minute",
      keyGenerator: buildRateLimitKey,
    });
    app.setErrorHandler(errorHandler);
    app.get("/rl", async () => ({ ok: true }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it("returns 429 with the errorHandler body and rate-limit headers once max is exceeded", async () => {
    const headers = { "accept-language": "en-US" };

    const first = await app.inject({ method: "GET", url: "/rl", headers });
    expect(first.statusCode).toBe(200);
    expect(first.headers["x-ratelimit-limit"]).toBe("2");
    expect(first.headers["x-ratelimit-remaining"]).toBe("1");

    const second = await app.inject({ method: "GET", url: "/rl", headers });
    expect(second.statusCode).toBe(200);
    expect(second.headers["x-ratelimit-remaining"]).toBe("0");

    const third = await app.inject({ method: "GET", url: "/rl", headers });
    expect(third.statusCode).toBe(429);
    expect(JSON.parse(third.body)).toEqual({
      error: { code: "REQUEST_ERROR", message: "Request error" },
    });
    expect(third.headers["x-ratelimit-limit"]).toBe("2");
    expect(third.headers["x-ratelimit-remaining"]).toBe("0");
    expect(third.headers["x-ratelimit-reset"]).toBe("60");
    expect(third.headers["retry-after"]).toBe("60");
  });
});

describe("rate limit with global disabled (RATE_LIMIT_DISABLED)", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    await app.register(rateLimit, { global: false, keyGenerator: buildRateLimitKey });
    app.setErrorHandler(errorHandler);
    // No config.rateLimit — the disabled global limit must NOT throttle this.
    app.get("/unlimited", async () => ({ ok: true }));
    // Auth-like route: its per-route cap must survive the disabled global limit.
    app.post(
      "/auth/login",
      { config: { rateLimit: { max: 2, timeWindow: "1 minute" } } },
      async () => ({ ok: true }),
    );
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it("drops the global limit but keeps per-route auth limits enforced", async () => {
    // The global limit is gone: five requests all succeed (no x-ratelimit headers).
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({ method: "GET", url: "/unlimited" });
      expect(res.statusCode).toBe(200);
      expect(res.headers["x-ratelimit-limit"]).toBeUndefined();
    }

    // The auth route's per-route cap still applies: the third request is 429.
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({ method: "POST", url: "/auth/login" });
      if (i < 2) {
        expect(res.statusCode).toBe(200);
      } else {
        expect(res.statusCode).toBe(429);
      }
    }
  });
});
