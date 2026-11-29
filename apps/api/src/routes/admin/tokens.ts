import { adminRoleRank } from "@loyaltyos/permissions";
import type { OrganizationMembership } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { prisma } from "../../db.js";
import { audit } from "../../lib/audit.js";
import { LoyaltyError } from "../../lib/errors.js";
import { generateToken, MAX_TOKEN_DAYS } from "../../lib/personal-access-token.js";
import { resolveDefaultMembership } from "../../lib/tenancy-users.js";

const createTokenSchema = z.object({
  name: z.string().min(1).max(200),
  role: z.enum(["SUPER_ADMIN", "OPERATOR", "ANALYST"]),
  days: z.number().int().min(1).max(MAX_TOKEN_DAYS),
});

const tokenSelect = {
  id: true,
  name: true,
  prefix: true,
  role: true,
  expiresAt: true,
  lastUsedAt: true,
  revokedAt: true,
  createdAt: true,
  membershipId: true,
} as const;

// Resolves the requester's ACTIVE membership for the active org. In legacy mode
// `request.organizationId` is null, so fall back to the deterministic default
// membership (rule 7). Returns null when there is no usable membership.
async function resolveRequesterMembership(request: {
  userId: string | null;
  organizationId: string | null;
}): Promise<OrganizationMembership | null> {
  const userId = request.userId;
  if (!userId) {
    return null;
  }
  if (request.organizationId) {
    return prisma.organizationMembership.findFirst({
      where: { userId, organizationId: request.organizationId, status: "ACTIVE" },
    });
  }
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user) {
    return null;
  }
  return resolveDefaultMembership(prisma, { id: userId, email: user.email });
}

function isSubset(subset: readonly string[], superset: readonly string[]): boolean {
  return subset.every((programId) => superset.includes(programId));
}

export function adminTokensRoutes(app: FastifyInstance, _opts: unknown, done: () => void): void {
  // A token must never mint or revoke another token. These routes require a real
  // admin session; a PAT request arrives with `request.patId` set and is rejected.
  app.addHook("preHandler", (request, _reply, done) => {
    if (request.patId) {
      done(new LoyaltyError("FORBIDDEN", 403));
      return;
    }
    done();
  });

  /** POST /admin/tokens — create a personal access token (shown once) */
  app.post("/admin/tokens", async (request, reply) => {
    const ownerRole = request.adminRole;
    const membership = await resolveRequesterMembership(request);
    if (!request.userId || !ownerRole || !membership) {
      throw new LoyaltyError("UNAUTHORIZED", 401);
    }

    const body = createTokenSchema.parse(request.body);

    // A token may never out-rank its owner.
    if (adminRoleRank(body.role) > adminRoleRank(ownerRole)) {
      throw new LoyaltyError("FORBIDDEN", 403);
    }

    const { token, tokenHash, prefix } = generateToken();
    const expiresAt = new Date(Date.now() + body.days * 24 * 60 * 60 * 1000);

    const created = await prisma.personalAccessToken.create({
      data: {
        membershipId: membership.id,
        adminUserId: request.adminId ?? null,
        name: body.name,
        tokenHash,
        prefix,
        role: body.role,
        expiresAt,
      },
      select: tokenSelect,
    });

    await audit(request.programId, request.actor, "OTHER", "personal_access_token", created.id, {
      action: "token.create",
      name: body.name,
      role: body.role,
    });

    return reply.status(201).send({ data: { ...created, token } });
  });

  /** GET /admin/tokens — list tokens (own for everyone, org/scope for SUPER_ADMIN) */
  app.get("/admin/tokens", async (request, reply) => {
    const ownerRole = request.adminRole;
    if (!request.userId || !ownerRole) {
      throw new LoyaltyError("UNAUTHORIZED", 401);
    }

    const select = {
      ...tokenSelect,
      membership: { select: { user: { select: { email: true } } } },
    } as const;

    // Own tokens: memberships bound to this user in the active org only. (Consistent
    // with DELETE, which 404s a token outside the active org rather than leaking it.)
    if (ownerRole !== "SUPER_ADMIN") {
      const membership = await resolveRequesterMembership(request);
      if (!membership) {
        throw new LoyaltyError("UNAUTHORIZED", 401);
      }
      const tokens = await prisma.personalAccessToken.findMany({
        where: {
          membership: { userId: request.userId, organizationId: membership.organizationId },
        },
        select,
        orderBy: { createdAt: "desc" },
      });
      return reply.send({ data: tokens });
    }

    const membership = await resolveRequesterMembership(request);
    if (!membership) {
      throw new LoyaltyError("UNAUTHORIZED", 401);
    }

    // Whole-org SUPER_ADMIN (empty programIds): every token in the active org.
    if (membership.programIds.length === 0) {
      const tokens = await prisma.personalAccessToken.findMany({
        where: { membership: { organizationId: membership.organizationId } },
        select,
        orderBy: { createdAt: "desc" },
      });
      return reply.send({ data: tokens });
    }

    // Program-limited SUPER_ADMIN: memberships whose programIds are non-empty and
    // a subset of the requester's (never whole-org memberships). Prisma cannot
    // express `<@` on a nested filter, so prefilter org + non-empty and apply the
    // subset check in JS (the candidate set is small), then strip programIds.
    const rows = await prisma.personalAccessToken.findMany({
      where: {
        membership: {
          organizationId: membership.organizationId,
          programIds: { isEmpty: false },
        },
      },
      select: {
        ...tokenSelect,
        membership: {
          select: { user: { select: { email: true } }, programIds: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    const tokens = rows
      .filter((row) => isSubset(row.membership.programIds, membership.programIds))
      .map((row) => ({ ...row, membership: { user: row.membership.user } }));
    return reply.send({ data: tokens });
  });

  /** DELETE /admin/tokens/:id — revoke a token (own, or in-scope for SUPER_ADMIN) */
  app.delete("/admin/tokens/:id", async (request, reply) => {
    const ownerRole = request.adminRole;
    if (!request.userId || !ownerRole) {
      throw new LoyaltyError("UNAUTHORIZED", 401);
    }

    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);

    const token = await prisma.personalAccessToken.findUnique({
      where: { id },
      select: {
        revokedAt: true,
        membership: { select: { organizationId: true, userId: true, programIds: true } },
      },
    });

    const membership = await resolveRequesterMembership(request);

    // A token outside the requester's org is indistinguishable from one that does
    // not exist, so a caller cannot probe for other tenants' tokens.
    if (!token || !membership || token.membership.organizationId !== membership.organizationId) {
      throw new LoyaltyError("NOT_FOUND", 404);
    }

    let canRevoke = token.membership.userId === request.userId;
    if (!canRevoke && ownerRole === "SUPER_ADMIN") {
      if (membership.programIds.length === 0) {
        canRevoke = true; // whole-org: any membership in the org
      } else if (
        token.membership.programIds.length > 0 &&
        isSubset(token.membership.programIds, membership.programIds)
      ) {
        canRevoke = true; // program-limited: non-whole-org subset only
      }
    }
    if (!canRevoke) {
      throw new LoyaltyError("FORBIDDEN", 403);
    }

    if (token.revokedAt) {
      return reply.send({ data: { id, revoked: false } });
    }

    await prisma.personalAccessToken.update({
      where: { id },
      data: { revokedAt: new Date() },
    });

    await audit(request.programId, request.actor, "OTHER", "personal_access_token", id, {
      action: "token.revoke",
    });

    return reply.send({ data: { id, revoked: true } });
  });

  done();
}
