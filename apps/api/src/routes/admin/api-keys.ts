import { can } from "@loyaltyos/permissions";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { prisma } from "../../db.js";
import { audit } from "../../lib/audit.js";
import { LoyaltyError } from "../../lib/errors.js";
import { generateApiKey } from "../../lib/personal-access-token.js";

const MAX_GRACE_HOURS = 168; // 7 days
const DEFAULT_GRACE_HOURS = 24;

const createApiKeySchema = z.object({
  name: z.string().min(1).max(200),
  scope: z.enum(["SERVER", "CLIENT"]),
  expiresAt: z.string().datetime().optional(),
});

const rotateApiKeySchema = z.object({
  mode: z.enum(["immediate", "grace"]),
  graceHours: z.number().int().min(1).max(MAX_GRACE_HOURS).optional(),
});

const apiKeySelect = {
  id: true,
  name: true,
  prefix: true,
  scope: true,
  isActive: true,
  expiresAt: true,
  lastUsedAt: true,
  previousKeyExpiresAt: true,
  createdAt: true,
} as const;

export function adminApiKeysRoutes(app: FastifyInstance, _opts: unknown, done: () => void): void {
  // An API key must never mint, rotate, or revoke another API key. These routes
  // require a real admin session; a PAT request arrives with `request.patId` set
  // and is rejected. API-key requests have no `userId` and are blocked earlier by
  // the admin-session guard's deny-by-default on `/admin/*`.
  app.addHook("preHandler", (request, _reply, done) => {
    if (request.patId) {
      done(new LoyaltyError("FORBIDDEN", 403));
      return;
    }
    done();
  });

  /** GET /admin/api-keys — list keys for the active program */
  app.get("/admin/api-keys", async (request, reply) => {
    const programId = request.programId;
    if (!programId) {
      throw new LoyaltyError("UNAUTHORIZED", 401);
    }

    const keys = await prisma.apiKey.findMany({
      where: { programId },
      select: apiKeySelect,
      orderBy: { createdAt: "desc" },
    });
    return reply.send({ data: keys });
  });

  /** POST /admin/api-keys — create a key (shown once) for the active program */
  app.post("/admin/api-keys", async (request, reply) => {
    const programId = request.programId;
    if (!programId) {
      throw new LoyaltyError("UNAUTHORIZED", 401);
    }

    const body = createApiKeySchema.parse(request.body);

    // SERVER keys authenticate server-to-server integrations with full program
    // scope; only SUPER_ADMIN may mint them. CLIENT keys (widget) are OPERATOR+.
    if (body.scope === "SERVER" && !can(request.adminRole, "apiKeys.server.write")) {
      throw new LoyaltyError("FORBIDDEN", 403);
    }

    if (body.expiresAt && new Date(body.expiresAt).getTime() <= Date.now()) {
      throw new LoyaltyError("INVALID_INPUT", 400);
    }

    const { token, tokenHash, prefix } = generateApiKey();

    const created = await prisma.apiKey.create({
      data: {
        programId,
        keyHash: tokenHash,
        prefix,
        name: body.name,
        scope: body.scope,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
      },
      select: apiKeySelect,
    });

    await audit(request.programId, request.actor, "OTHER", "api_key", created.id, {
      action: "api_key.create",
      name: body.name,
      scope: body.scope,
    });

    return reply.status(201).send({ data: { ...created, token } });
  });

  /** POST /admin/api-keys/:id/rotate — regenerate in place with an optional grace window */
  app.post("/admin/api-keys/:id/rotate", async (request, reply) => {
    const programId = request.programId;
    if (!programId) {
      throw new LoyaltyError("UNAUTHORIZED", 401);
    }

    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const body = rotateApiKeySchema.parse(request.body);

    const existing = await prisma.apiKey.findFirst({
      where: { id, programId },
      select: { id: true, keyHash: true, scope: true, isActive: true },
    });

    // A key outside the active program is indistinguishable from one that does
    // not exist, so a caller cannot probe for another program's keys.
    if (!existing) {
      throw new LoyaltyError("NOT_FOUND", 404);
    }

    if (existing.scope === "SERVER" && !can(request.adminRole, "apiKeys.server.write")) {
      throw new LoyaltyError("FORBIDDEN", 403);
    }

    // Rotating a revoked key must not mint a new secret.
    if (!existing.isActive) {
      throw new LoyaltyError("API_KEY_REVOKED", 409);
    }

    const graceHours = body.mode === "grace" ? (body.graceHours ?? DEFAULT_GRACE_HOURS) : null;
    const { token, tokenHash, prefix } = generateApiKey();

    const rotated = await prisma.apiKey.update({
      where: { id },
      data: {
        keyHash: tokenHash,
        prefix,
        previousKeyHash: existing.keyHash,
        previousKeyExpiresAt:
          graceHours !== null ? new Date(Date.now() + graceHours * 60 * 60 * 1000) : null,
      },
      select: apiKeySelect,
    });

    await audit(request.programId, request.actor, "OTHER", "api_key", id, {
      action: "api_key.rotate",
      mode: body.mode,
      graceHours,
    });

    return reply.send({ data: { ...rotated, token } });
  });

  /** DELETE /admin/api-keys/:id — revoke a key (invalidates current and previous) */
  app.delete("/admin/api-keys/:id", async (request, reply) => {
    const programId = request.programId;
    if (!programId) {
      throw new LoyaltyError("UNAUTHORIZED", 401);
    }

    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);

    const existing = await prisma.apiKey.findFirst({
      where: { id, programId },
      select: { id: true, isActive: true, scope: true },
    });

    if (!existing) {
      throw new LoyaltyError("NOT_FOUND", 404);
    }

    if (existing.scope === "SERVER" && !can(request.adminRole, "apiKeys.server.write")) {
      throw new LoyaltyError("FORBIDDEN", 403);
    }

    if (!existing.isActive) {
      return reply.send({ data: { id, revoked: false } });
    }

    await prisma.apiKey.update({
      where: { id },
      data: { isActive: false },
    });

    await audit(request.programId, request.actor, "OTHER", "api_key", id, {
      action: "api_key.revoke",
    });

    return reply.send({ data: { id, revoked: true } });
  });

  done();
}
