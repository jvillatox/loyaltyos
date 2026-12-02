import { createHash, timingSafeEqual } from "node:crypto";

import type { AdminRole } from "@loyaltyos/permissions";
import { isAdminRole, minAdminRole } from "@loyaltyos/permissions";
import {
  resolveOrganizationIdCached,
  resolveTenantRlsMode,
  runWithTenant,
} from "@loyaltyos/tenancy";
import type { AuditActorType, OrganizationMembership } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";

import { prisma } from "../db.js";
import { resolveAdminUserByEmail, resolveUserIdForAdminUser } from "../lib/admin-user-bridge.js";
import type { AuditActor } from "../lib/audit.js";
import { adminAuthMode, adminLucia } from "../lib/auth/admin-lucia.js";
import { lucia } from "../lib/auth/lucia.js";
import { LoyaltyError } from "../lib/errors.js";
import { MEMBER_TOKEN_PREFIX } from "../lib/member-session-token.js";
import { hashToken, PAT_PREFIX } from "../lib/personal-access-token.js";
import {
  resolveDefaultMembership,
  resolveDefaultProgramId,
  validateProgramInMembership,
} from "../lib/tenancy-users.js";

declare module "fastify" {
  interface FastifyRequest {
    programId: string;
    apiKeyScope: string;
    memberId: string | null;
    // Identity-root User.id (PR 7). Set for any authenticated admin (session or
    // PAT); distinct from `adminId` (the legacy AdminUser.id bridge, nullable).
    userId: string | null;
    adminId: string | null;
    adminRole: AdminRole | null;
    // Active organization id resolved from the admin's membership. Null in
    // `legacy` mode where the org is derived from programId instead.
    organizationId: string | null;
    // Set when the persisted active org/program was unavailable and the request
    // fell back to a valid one, so the panel can explain the switch (PR 12).
    tenancyNotice: "ORG_UNAVAILABLE" | "PROGRAM_UNAVAILABLE" | null;
    patId: string | null;
    memberTokenReadOnly: boolean;
    actor: AuditActor;
  }
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

// Resolves the active program for an admin session in `user` mode (rule 8). A
// client-supplied `X-Program-Id` is validated strictly (403 on a program outside
// the membership scope or the active org); otherwise the session's persisted
// program is used when still valid, falling back to the deterministic default.
async function resolveSessionProgramId(
  membership: OrganizationMembership,
  sessionProgramId: string | null,
  headerProgramId: string | undefined,
  preferredProgramId: string | null,
): Promise<string | null> {
  if (headerProgramId) {
    if (!(await validateProgramInMembership(prisma, membership, headerProgramId))) {
      throw new LoyaltyError("FORBIDDEN", 403);
    }
    return headerProgramId;
  }
  if (
    sessionProgramId &&
    (await validateProgramInMembership(prisma, membership, sessionProgramId))
  ) {
    return sessionProgramId;
  }
  return resolveDefaultProgramId(prisma, membership, preferredProgramId);
}

// eslint-disable-next-line @typescript-eslint/require-await
async function authPluginImpl(app: FastifyInstance): Promise<void> {
  app.decorateRequest("programId", "");
  app.decorateRequest("apiKeyScope", "");
  app.decorateRequest("memberId", null);
  app.decorateRequest("userId", null);
  app.decorateRequest("adminId", null);
  app.decorateRequest("adminRole", null);
  app.decorateRequest("organizationId", null);
  app.decorateRequest("tenancyNotice", null);
  app.decorateRequest("patId", null);
  app.decorateRequest("memberTokenReadOnly", false);
  // Fastify 5 rejects reference-type request decorators (the object would be
  // shared across requests), so decorate a null placeholder; the preHandler
  // below assigns a fresh actor on every request before any consumer reads it.
  app.decorateRequest("actor", null as unknown as AuditActor);

  app.addHook("preHandler", async (request, reply) => {
    // Replace shared default actor with a fresh per-request instance
    request.actor = { type: "SYSTEM" as AuditActorType, id: "anonymous" };

    // Resolved (decoded) route path, not the raw URL — `request.url` preserves
    // %xx encoding, which would let an encoded path skip the whitelist below.
    const path = request.routeOptions.url ?? "";

    // Health/readiness checks are always public (exact match — no prefix).
    if (path === "/healthz" || path === "/readyz") {
      return;
    }

    // Metrics expose per-program business data (leaks across tenants), so they
    // are token-gated in production and hidden entirely when no token is set.
    if (path === "/metrics") {
      const metricsToken = process.env.METRICS_TOKEN;
      if (!metricsToken) {
        if (process.env.NODE_ENV === "production") {
          // Hide /metrics behind a 404. Sending directly (instead of
          // reply.callNotFound()) avoids re-entering this preHandler hook with
          // the 404 route context, where `routeOptions.url` is undefined and the
          // request would fall through to the API-key check and return 401.
          return reply.code(404).send({
            message: `Route ${request.method}:${request.url} not found`,
            error: "Not Found",
            statusCode: 404,
          });
        }
        return; // open in dev/test
      }

      const authHeader = request.headers.authorization;
      const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
      if (bearer && safeTokenEqual(bearer, metricsToken)) {
        return;
      }
      throw Object.assign(new Error("Invalid metrics token"), { statusCode: 401 });
    }

    // Skip auth for public routes (magic link, admin login, etc.)
    if (
      path.startsWith("/api/v1/auth/") ||
      path === "/api/v1/admin/login" ||
      path === "/api/v1/admin/logout"
    ) {
      return;
    }

    // 1. Try admin session first (cookie)
    const cookieHeader = request.headers.cookie;
    if (cookieHeader) {
      const adminSessionId = adminLucia.readSessionCookie(cookieHeader);
      if (adminSessionId) {
        // `adminLucia` shares Lucia's global `Register.Lucia` types, which are
        // derived from the member lucia (lib/auth/lucia.ts) and therefore lack the
        // admin-only fields (`status`, `locale`, `activeOrganizationId`,
        // `activeProgramId`). The adapter targets `User` and persists the admin
        // session attributes, so cast to the admin shape actually returned here.
        const { session, user } = (await adminLucia.validateSession(adminSessionId)) as unknown as {
          session: { activeOrganizationId: string | null; activeProgramId: string | null };
          user: {
            id: string;
            email: string | null;
            name: string | null;
            locale: string | null;
            status: string | null;
          } | null;
        };
        if (user) {
          const email = user.email;
          if (email) {
            const mode = adminAuthMode();
            if (mode === "user") {
              // Per-request verification (no caching): the User is read fresh by
              // validateSession; the membership is read fresh here, so a disabled
              // User/membership or role change takes effect on the next request.
              if (user.status !== "ACTIVE") {
                throw new LoyaltyError("UNAUTHORIZED", 401);
              }

              // Only GET /admin/me reconciles an unavailable active org/program
              // (fallback + session persistence + notice). Every other request
              // fails fast with 409 TENANCY_SCOPE_CHANGED so a stale panel never
              // mixes cached old-org data with new-org data, nor writes into the
              // wrong org.
              const isAdminMe = request.method === "GET" && path === "/api/v1/admin/me";

              const activeOrgId = session.activeOrganizationId ?? null;
              let notice: "ORG_UNAVAILABLE" | "PROGRAM_UNAVAILABLE" | null = null;

              let membership: OrganizationMembership | null;
              if (activeOrgId) {
                const activeMembership = await prisma.organizationMembership.findUnique({
                  where: {
                    userId_organizationId: { userId: user.id, organizationId: activeOrgId },
                  },
                });
                if (activeMembership && activeMembership.status === "ACTIVE") {
                  membership = activeMembership;
                } else {
                  // The persisted active org is gone (deleted or disabled). Fall
                  // back to another ACTIVE membership only for /admin/me (which
                  // persists the new selection and reports the switch); every
                  // other request 409s, and a bare 401 remains only when no
                  // ACTIVE membership is left at all.
                  const fallback = await resolveDefaultMembership(prisma, {
                    id: user.id,
                    email,
                  });
                  if (!fallback) {
                    throw new LoyaltyError("UNAUTHORIZED", 401);
                  }
                  if (isAdminMe) {
                    notice = "ORG_UNAVAILABLE";
                    membership = fallback;
                  } else {
                    throw new LoyaltyError("TENANCY_SCOPE_CHANGED", 409);
                  }
                }
              } else {
                membership = await resolveDefaultMembership(prisma, { id: user.id, email });
              }
              if (!membership) {
                throw new LoyaltyError("UNAUTHORIZED", 401);
              }

              const adminUser = await resolveAdminUserByEmail(prisma, email);
              const sessionProgramId = session.activeProgramId ?? null;
              const headerProgramId = request.headers["x-program-id"] as string | undefined;

              let programId: string | null;
              if (headerProgramId) {
                if (!(await validateProgramInMembership(prisma, membership, headerProgramId))) {
                  throw new LoyaltyError("FORBIDDEN", 403);
                }
                programId = headerProgramId;
              } else if (sessionProgramId) {
                if (await validateProgramInMembership(prisma, membership, sessionProgramId)) {
                  programId = sessionProgramId;
                } else if (!isAdminMe) {
                  // The persisted program is out of scope (moved org or narrowed
                  // membership); only /admin/me reconciles.
                  throw new LoyaltyError("TENANCY_SCOPE_CHANGED", 409);
                } else {
                  programId = await resolveDefaultProgramId(
                    prisma,
                    membership,
                    adminUser?.programId ?? null,
                  );
                  notice = notice ?? "PROGRAM_UNAVAILABLE";
                }
              } else {
                programId = await resolveDefaultProgramId(
                  prisma,
                  membership,
                  adminUser?.programId ?? null,
                );
              }

              request.userId = user.id;
              request.adminId = adminUser?.id ?? null;
              request.adminRole = isAdminRole(membership.role) ? membership.role : null;
              request.organizationId = membership.organizationId;
              request.programId = programId ?? "";
              request.apiKeyScope = "SERVER";
              request.tenancyNotice = notice;
              request.actor = {
                type: "ADMIN_USER",
                id: user.id,
                adminUserId: adminUser?.id ?? null,
              };
              return;
            }

            // legacy: AdminUser is the source of truth (rollback window).
            const adminUser = await resolveAdminUserByEmail(prisma, email);
            if (!adminUser?.isActive) {
              throw new LoyaltyError("UNAUTHORIZED", 401);
            }
            request.userId = user.id;
            request.adminId = adminUser.id;
            request.adminRole = isAdminRole(adminUser.role) ? adminUser.role : null;
            request.organizationId = null;
            request.programId = adminUser.programId;
            request.apiKeyScope = "SERVER";
            request.actor = {
              type: "ADMIN_USER",
              id: user.id,
              adminUserId: adminUser.id,
            };
            return;
          }
        }
      }
    }

    // 2. Try member session cookie
    if (cookieHeader) {
      const sessionId = lucia.readSessionCookie(cookieHeader);
      if (sessionId) {
        const { session: _session, user } = await lucia.validateSession(sessionId);
        if (user) {
          request.memberId = user.id;
          request.programId = user.programId;
          request.apiKeyScope = "MEMBER";
          request.actor = { type: "MEMBER", id: user.id };
          return;
        }
      }
    }

    // 2b. Personal access token (Authorization: Bearer lopat_…)
    const authorization = request.headers.authorization;
    const bearerToken = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : "";
    if (bearerToken.startsWith(PAT_PREFIX)) {
      const token = await prisma.personalAccessToken.findUnique({
        where: { tokenHash: hashToken(bearerToken) },
        include: { membership: { include: { user: true } }, adminUser: true },
      });

      if (!token || token.revokedAt) {
        throw Object.assign(new Error("Invalid token"), { statusCode: 401 });
      }
      if (token.expiresAt < new Date()) {
        throw Object.assign(new Error("Token has expired"), { statusCode: 401 });
      }

      if (adminAuthMode() === "user") {
        // PAT is bound to a membership (PR 8). The effective role is
        // min(token.role, membership.role) and the program scope comes from the
        // membership, both read fresh here so deactivating or demoting the
        // membership/User blocks the very next request.
        const membership = token.membership;
        if (membership.status !== "ACTIVE") {
          throw new LoyaltyError("UNAUTHORIZED", 401);
        }
        if (membership.user.status !== "ACTIVE") {
          throw new LoyaltyError("UNAUTHORIZED", 401);
        }

        const adminUser = await resolveAdminUserByEmail(prisma, membership.user.email);
        const programId = await resolveSessionProgramId(
          membership,
          null, // no persisted program for a PAT
          request.headers["x-program-id"] as string | undefined,
          adminUser?.programId ?? null, // default program = owner's AdminUser program
        );

        request.userId = membership.userId;
        request.adminId = adminUser?.id ?? null;
        request.adminRole = minAdminRole(token.role, membership.role);
        request.organizationId = membership.organizationId;
        request.programId = programId ?? "";
        request.apiKeyScope = "SERVER";
        request.patId = token.id;
        // A PAT never falls back across the tenant boundary, so there is no notice.
        request.tenancyNotice = null;
        request.actor = {
          type: "ADMIN_USER",
          id: membership.userId,
          patId: token.id,
          adminUserId: adminUser?.id ?? null,
        };
      } else {
        // legacy: PAT bound to owner's AdminUser (unchanged behavior).
        if (!token.adminUser?.isActive) {
          throw Object.assign(new Error("Token owner is inactive"), { statusCode: 401 });
        }
        const tokenProgramId = request.headers["x-program-id"] as string | undefined;
        if (tokenProgramId && tokenProgramId !== token.adminUser.programId) {
          throw new LoyaltyError("FORBIDDEN", 403);
        }
        const ownerUserId = await resolveUserIdForAdminUser(prisma, token.adminUser.id);
        request.userId = ownerUserId;
        request.adminId = token.adminUser.id;
        request.adminRole = minAdminRole(token.role, token.adminUser.role);
        request.organizationId = null;
        request.programId = token.adminUser.programId;
        request.apiKeyScope = "SERVER";
        request.patId = token.id;
        request.actor = {
          type: "ADMIN_USER",
          id: token.adminUser.id,
          patId: token.id,
          adminUserId: token.adminUser.id,
        };
      }

      // Avoid a write on every request: refresh lastUsedAt at most once a minute.
      const now = new Date();
      if (!token.lastUsedAt || now.getTime() - token.lastUsedAt.getTime() > 60_000) {
        await prisma.personalAccessToken.update({
          where: { id: token.id },
          data: { lastUsedAt: now },
        });
      }
      return;
    }

    // 2c. Member session token (Authorization: Bearer lomem_…)
    if (bearerToken.startsWith(MEMBER_TOKEN_PREFIX)) {
      const token = await prisma.memberSessionToken.findUnique({
        where: { tokenHash: hashToken(bearerToken) },
        include: { member: true },
      });

      if (!token || token.revokedAt !== null || token.member.deletedAt !== null) {
        throw Object.assign(new Error("Invalid token"), { statusCode: 401 });
      }
      if (token.expiresAt < new Date()) {
        throw Object.assign(new Error("Token has expired"), { statusCode: 401 });
      }

      // A token is bound to its member's program; a client must not switch tenants.
      const tokenProgramId = request.headers["x-program-id"] as string | undefined;
      if (tokenProgramId && tokenProgramId !== token.member.programId) {
        throw new LoyaltyError("FORBIDDEN", 403);
      }

      request.memberId = token.member.id;
      request.programId = token.member.programId;
      request.apiKeyScope = "MEMBER";
      request.memberTokenReadOnly = token.readOnly;
      request.actor = { type: "MEMBER", id: token.member.id };
      return;
    }

    // 3. Fall back to API key
    const apiKey = request.headers["x-api-key"] as string | undefined;
    const programId = request.headers["x-program-id"] as string | undefined;

    if (!apiKey) {
      throw Object.assign(new Error("Missing X-API-Key header or valid session"), {
        statusCode: 401,
      });
    }

    let key = await prisma.apiKey.findUnique({
      where: { keyHash: hashToken(apiKey) },
    });

    // A rotated key keeps its previous value valid for a grace window. Accept the
    // previous key only while the window is open (isActive && future expiry).
    if (!key) {
      const previous = await prisma.apiKey.findUnique({
        where: { previousKeyHash: hashToken(apiKey) },
      });
      if (
        previous?.isActive &&
        previous.previousKeyExpiresAt &&
        previous.previousKeyExpiresAt > new Date()
      ) {
        key = previous;
      }
    }

    if (!key?.isActive) {
      throw Object.assign(new Error("Invalid API key"), { statusCode: 401 });
    }

    if (key.expiresAt && key.expiresAt < new Date()) {
      throw Object.assign(new Error("API key has expired"), { statusCode: 401 });
    }

    await prisma.apiKey.update({
      where: { id: key.id },
      data: { lastUsedAt: new Date() },
    });

    // The key is scoped to its own program. A client must not switch tenants by
    // sending a different X-Program-Id than the key's programId.
    if (programId && programId !== key.programId) {
      throw new LoyaltyError("FORBIDDEN", 403);
    }
    request.programId = key.programId;
    request.apiKeyScope = key.scope;
    request.actor = { type: "API_KEY", id: key.id };
  });

  // Establish the tenant context for the rest of the request lifecycle. This runs
  // as a second `preHandler` hook (after the auth hook above has resolved
  // `request.programId`) so the AsyncLocalStorage context surrounds the route
  // handler. The callback form wraps `done()` in `runWithTenant`, which propagates
  // the context synchronously into the handler and any awaits inside it.
  //
  // Skipped entirely when TENANCY_RLS=off (the default) so there is no per-request
  // query overhead, and for routes without a resolved program (health, auth, …).
  app.addHook("preHandler", (request, _reply, done) => {
    if (resolveTenantRlsMode() === "off") {
      done();
      return;
    }

    // An admin session in `user` mode resolves the org directly from the active
    // membership; otherwise derive it from the program (the pre-context path).
    const organizationId = request.organizationId;
    const programId = request.programId;
    if (organizationId) {
      void runWithTenant({ organizationId, programId: programId || undefined }, () => {
        done();
      });
      return;
    }
    if (!programId) {
      done();
      return;
    }

    // `app_org_for_program` (SECURITY DEFINER) is tried first, so no tenant context
    // is needed to resolve the org; the direct read is only a fallback under `off`.
    // The short in-memory cache (invalidated by tenancy:move-program) absorbs the
    // round-trip on hot paths.
    resolveOrganizationIdCached(prisma, programId)
      .then((resolvedOrganizationId) => {
        void runWithTenant({ organizationId: resolvedOrganizationId, programId }, () => {
          done();
        });
      })
      .catch((error: unknown) => {
        done(error as Error);
      });
  });
}

export const authPlugin = fp(authPluginImpl, { name: "auth" });
export default authPlugin;
