import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import {
  createBullMQMetrics,
  createFastifyMetricsPlugin,
  createHttpMetrics,
  createMetricsRegistry,
  Registry,
  setupDefaultMetrics,
} from "@loyaltyos/telemetry";
import Fastify from "fastify";

import { prisma } from "./db.js";
import { getBusinessMetrics, getBusinessMetricsRegistry } from "./lib/business-metrics.js";
import { errorHandler } from "./lib/error-handler.js";
import { buildRateLimitKey } from "./lib/rate-limit-key.js";
import { adminRbacPlugin } from "./plugins/admin-rbac.js";
import { adminSessionGuard } from "./plugins/admin-session-guard.js";
import { ambientTxPlugin } from "./plugins/ambient-tx.js";
import { authPlugin } from "./plugins/auth.js";
import { routePolicyPlugin } from "./plugins/route-policy.js";
import { adminAiRoutes } from "./routes/admin/ai.js";
import { adminApiKeysRoutes } from "./routes/admin/api-keys.js";
import { adminAuthRoutes } from "./routes/admin/auth.js";
import { adminBadgesRoutes } from "./routes/admin/badges.js";
import { adminCampaignsRoutes } from "./routes/admin/campaigns.js";
import { adminCoalitionRoutes } from "./routes/admin/coalition.js";
import { adminCouponsRoutes } from "./routes/admin/coupons.js";
import { adminGiftCardsRoutes } from "./routes/admin/giftcards.js";
import { adminNotificationsRoutes } from "./routes/admin/notifications.js";
import { adminPointAdjustmentsRoutes } from "./routes/admin/point-adjustments.js";
import { adminProgramsRoutes } from "./routes/admin/programs.js";
import { adminRewardsRoutes } from "./routes/admin/rewards.js";
import { adminSegmentsRoutes } from "./routes/admin/segments.js";
import { adminStatsRoutes } from "./routes/admin/stats.js";
import { adminTiersRoutes } from "./routes/admin/tiers.js";
import { adminTokensRoutes } from "./routes/admin/tokens.js";
import { authRoutes } from "./routes/auth.js";
import { coalitionRoutes } from "./routes/coalition.js";
import { couponsRoutes } from "./routes/coupons.js";
import { eventsRoutes } from "./routes/events.js";
import { giftCardsRoutes } from "./routes/giftcards.js";
import { healthRoutes } from "./routes/health.js";
import { membersRoutes } from "./routes/members.js";
import { rewardsRoutes } from "./routes/rewards.js";
import { statsRoutes } from "./routes/stats.js";

interface BullMQMetricsExport {
  bullmqQueueDepth: { set: (labels: Record<string, string>, val: number) => void };
  bullmqJobDuration: { observe: (labels: Record<string, string>, val: number) => void };
  bullmqJobCounter: { inc: (labels: Record<string, string>) => void };
}

export interface RouteCatalogEntry {
  method: string;
  url: string;
}

declare module "fastify" {
  interface FastifyInstance {
    routeCatalog: RouteCatalogEntry[];
  }
}

let metricsExports: BullMQMetricsExport | null = null;

export function getBullMQMetrics(): BullMQMetricsExport | null {
  return metricsExports;
}

export async function buildApp(opts: { logger?: boolean } = {}) {
  const enableLogger = opts.logger ?? process.env.LOG_LEVEL !== "silent";

  const app = Fastify({
    logger: enableLogger
      ? {
          level: process.env.LOG_LEVEL ?? "info",
          redact: {
            paths: ["req.body.code", "req.body.giftCardCode", "*.code"],
            censor: "[REDACTED]",
          },
        }
      : false,
    genReqId: () => crypto.randomUUID(),
  });

  // Catalog of every registered route (method + resolved url). Exposed so the
  // RBAC tests can assert that each `/api/v1/admin/*` route has a permission
  // entry — a route added without one would otherwise slip past deny-by-default.
  app.decorate("routeCatalog", [] as RouteCatalogEntry[]);
  app.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      app.routeCatalog.push({ method, url: route.url });
    }
  });

  // Fastify 5 rejects a bodyless request that declares `Content-Type:
  // application/json` (FST_ERR_CTP_EMPTY_JSON_BODY); Fastify 4 accepted it.
  // External integrations (and the widget/MCP clients) still send that header
  // on bodyless requests, so restore the Fastify 4 behavior server-side: an
  // empty body is treated as no body, everything else delegates to the default
  // JSON parser so the prototype-pollution protection is preserved.
  const defaultJsonParser = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    if (body.length === 0) {
      done(null, undefined);
      return;
    }
    // `parseAs: "string"` guarantees a string body, but the overload's
    // conditional type infers `string | Buffer`; the cast is safe. The default
    // parser is callback-based and completes via `done`, so the union return
    // type (void | Promise) is safely discarded.
    void defaultJsonParser(req, body as string, done);
  });

  // Metrics (before plugins to capture all traffic)
  const metricsRegistry = createMetricsRegistry();
  setupDefaultMetrics(metricsRegistry, "loyaltyos-api");
  const httpMetrics = createHttpMetrics(metricsRegistry);
  const bullmqMetrics = createBullMQMetrics(metricsRegistry);
  metricsExports = bullmqMetrics;

  // Merge HTTP + business registries for the /metrics endpoint
  const mergedRegistry = Registry.merge([metricsRegistry, getBusinessMetricsRegistry()]);

  // Security headers (helmet)
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:"],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
      },
    },
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
    frameguard: { action: "deny" },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  });

  // CORS — allowlist from env var, default to restrictive. `credentials: true`
  // forbids the wildcard `*`, so we drop it with a warning instead of passing it
  // to the cors plugin (which would treat it as a literal, non-matching origin).
  const rawCorsOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(",")
    : process.env.CORS_ORIGIN
      ? [process.env.CORS_ORIGIN]
      : [];

  const corsOrigins = rawCorsOrigins.map((s) => s.trim()).filter(Boolean);

  if (corsOrigins.includes("*")) {
    app.log.warn(
      "CORS_ORIGINS contains the wildcard '*', which is not supported with credentials: true. " +
        "Ignoring it — list the admin and portal origins and every merchant site that embeds the widget.",
    );
  }

  const allowedCorsOrigins = corsOrigins.filter((o) => o !== "*");

  await app.register(cors, {
    origin:
      allowedCorsOrigins.length > 0
        ? allowedCorsOrigins
        : process.env.NODE_ENV === "production"
          ? false
          : true,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-API-Key",
      "X-Program-Id",
      "Idempotency-Key",
    ],
    maxAge: 86400,
  });

  // Rate limiting — global default, keyed per credential so one token (or API
  // key) cannot be used to bypass the limit of another. RATE_LIMIT_DISABLED is
  // load-test-only: it drops the global 1000/min ceiling by registering the
  // plugin with `global: false`, but the per-route auth limits (admin login,
  // magic link, token creation) stay enforced. Running with it active in
  // production is a misconfiguration, so we warn and expose a gauge.
  const rateLimitDisabled = process.env.RATE_LIMIT_DISABLED === "1";
  await app.register(
    rateLimit,
    rateLimitDisabled
      ? { global: false, keyGenerator: buildRateLimitKey }
      : { max: 1000, timeWindow: "1 minute", keyGenerator: buildRateLimitKey },
  );
  getBusinessMetrics().rateLimitDisabled.set(rateLimitDisabled ? 1 : 0);
  if (rateLimitDisabled && process.env.NODE_ENV === "production") {
    app.log.warn(
      "RATE_LIMIT_DISABLED is active in production — the global rate limit is bypassed " +
        "(load tests only). Auth route limits (admin login, magic link, token creation) " +
        "remain enforced.",
    );
  }

  await app.register(swagger, {
    openapi: {
      info: {
        title: "LoyaltyOS API",
        version: "0.1.0",
        description: "Open source customer loyalty platform — REST API",
      },
      components: {
        securitySchemes: {
          apiKey: {
            type: "apiKey",
            name: "X-API-Key",
            in: "header",
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: "/docs",
  });

  // Error handling (must be set before routes to apply globally)
  app.setErrorHandler(errorHandler);

  // Telemetry — exposes /metrics and records HTTP stats
  await app.register(createFastifyMetricsPlugin, {
    registry: { registry: mergedRegistry, ...httpMetrics, ...bullmqMetrics },
  });

  // Public routes (before auth plugin)
  await app.register(authRoutes, { prefix: "/api/v1" });
  await app.register(adminAuthRoutes, { prefix: "/api/v1" });

  // Custom plugins
  await app.register(authPlugin);
  await app.register(ambientTxPlugin);
  await app.register(routePolicyPlugin);
  await app.register(adminSessionGuard);
  await app.register(adminRbacPlugin);

  // Protected routes (after auth plugin)
  await app.register(healthRoutes, { prefix: "/" });
  await app.register(membersRoutes, { prefix: "/api/v1" });
  await app.register(eventsRoutes, { prefix: "/api/v1" });
  await app.register(adminCampaignsRoutes, { prefix: "/api/v1" });
  await app.register(statsRoutes, { prefix: "/api/v1" });
  await app.register(adminSegmentsRoutes, { prefix: "/api/v1" });
  await app.register(adminStatsRoutes, { prefix: "/api/v1" });
  await app.register(adminBadgesRoutes, { prefix: "/api/v1" });
  await app.register(adminTiersRoutes, { prefix: "/api/v1" });
  await app.register(adminTokensRoutes, { prefix: "/api/v1" });
  await app.register(adminApiKeysRoutes, { prefix: "/api/v1" });
  await app.register(adminCouponsRoutes, { prefix: "/api/v1" });
  await app.register(adminGiftCardsRoutes, { prefix: "/api/v1" });
  await app.register(adminNotificationsRoutes, { prefix: "/api/v1" });
  await app.register(couponsRoutes, { prefix: "/api/v1" });
  await app.register(giftCardsRoutes, { prefix: "/api/v1" });
  await app.register(rewardsRoutes, { prefix: "/api/v1" });
  await app.register(adminRewardsRoutes, { prefix: "/api/v1" });
  await app.register(adminAiRoutes, { prefix: "/api/v1" });
  await app.register(coalitionRoutes, { prefix: "/api/v1" });
  await app.register(adminCoalitionRoutes, { prefix: "/api/v1" });
  await app.register(adminProgramsRoutes, { prefix: "/api/v1" });
  await app.register(adminPointAdjustmentsRoutes, { prefix: "/api/v1" });

  return app;
}

export { prisma };
