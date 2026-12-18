import crypto from "node:crypto";

import type { Prisma } from "@loyaltyos/db";
import { resolveTenantRlsMode } from "@loyaltyos/tenancy";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { prisma } from "../db.js";
import { lucia } from "../lib/auth/lucia.js";
import { LoyaltyError } from "../lib/errors.js";
import { notificationsService } from "../lib/notifications-setup.js";
import { resolvePortalUrl } from "../lib/portal-url.js";
import { withProgramContext } from "../lib/tenancy-context.js";

const TOKEN_MINUTES = 15;

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function generateToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

const magicLinkSchema = z.object({
  email: z.string().email().toLowerCase(),
  locale: z.string().optional(),
  programId: z.string().optional(),
});

const verifySchema = z.object({
  token: z.string().min(1),
});

async function triggerMagicLinkEmail(
  memberId: string,
  programId: string,
  magicLinkUrl: string,
  locale?: string,
): Promise<void> {
  try {
    // Fire-and-forget from the magic-link handler runs outside any request tenant
    // context, so scope the member read explicitly (docs/design/tenancy.md §2.5).
    const member = await withProgramContext(programId, () =>
      prisma.member.findFirst({
        where: { id: memberId },
        include: {
          pointAccount: true,
          memberTiers: { include: { tier: true } },
        },
      }),
    );

    const currentTier = member?.memberTiers.find((mt) => !mt.downgradedAt)?.tier?.name;

    await notificationsService.sendTrigger(programId, "auth.magic_link", memberId, {
      magicLinkUrl,
      _locale: locale ?? "es-MX",
      member: {
        id: member?.id,
        email: member?.email,
        phone: member?.phone,
        firstName: member?.firstName,
        lastName: member?.lastName,
        currentTier,
      },
    });
  } catch (err) {
    console.error("[Auth] Magic link notification failed:", err);
  }
}

const memberInclude = {
  program: { select: { defaultLocale: true, supportedLocales: true } },
};

type MagicLinkMember = Prisma.MemberGetPayload<{ include: typeof memberInclude }>;

// Resolves the member a magic-link request should target, without ever revealing
// to the caller whether (or where) an email exists. See the route handler for the
// two-tenancy-mode behavior. Returns `ambiguous` when the email matches more than
// one program (off mode only) so the handler can refuse to send a link.
async function resolveMagicLinkMember(
  email: string,
  requestedProgramId: string | null,
): Promise<{ member: MagicLinkMember | null; ambiguous: boolean }> {
  const rlsMode = resolveTenantRlsMode();

  if (rlsMode !== "off") {
    // audit/enforce: a programId is mandatory and must exist; otherwise the
    // request is answered with the same generic response as an unknown email.
    if (!requestedProgramId) return { member: null, ambiguous: false };
    try {
      const member = await withProgramContext(requestedProgramId, () =>
        prisma.member.findFirst({
          where: { email, programId: requestedProgramId, deletedAt: null },
          include: memberInclude,
        }),
      );
      return { member, ambiguous: false };
    } catch {
      // Program not found / org not resolvable — same generic outcome.
      return { member: null, ambiguous: false };
    }
  }

  // off: a valid programId scopes the search to that program. A programId that
  // does not exist falls through to the all-programs search (compatibility with
  // installs whose portal sends a stale/invented program id).
  if (requestedProgramId) {
    const program = await prisma.program.findUnique({
      where: { id: requestedProgramId },
      select: { id: true },
    });
    if (program) {
      const member = await prisma.member.findFirst({
        where: { email, programId: requestedProgramId, deletedAt: null },
        include: memberInclude,
      });
      return { member, ambiguous: false };
    }
  }

  const members = await prisma.member.findMany({
    where: { email, deletedAt: null },
    include: memberInclude,
  });
  if (members.length === 1) {
    return { member: members[0] ?? null, ambiguous: false };
  }
  if (members.length > 1) {
    return { member: null, ambiguous: true };
  }
  return { member: null, ambiguous: false };
}

export function authRoutes(app: FastifyInstance, _opts: unknown, done: () => void): void {
  /** POST /auth/magic-link — request a sign-in link (always 200 OK) */
  app.post(
    "/auth/magic-link",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const {
        email,
        locale: requestLocale,
        programId: bodyProgramId,
      } = magicLinkSchema.parse(request.body);

      const headerProgramId = request.headers["x-program-id"];
      const requestedProgramId =
        bodyProgramId ?? (typeof headerProgramId === "string" ? headerProgramId : null);

      const { member, ambiguous } = await resolveMagicLinkMember(email, requestedProgramId);

      if (member) {
        const programLocales = member.program?.supportedLocales ?? [];

        // Single validated locale resolution
        const requestedLocale =
          requestLocale && programLocales.includes(requestLocale) ? requestLocale : undefined;
        const effectiveLocale = requestedLocale ?? member.locale ?? member.program?.defaultLocale;

        // Persist locale on first contact
        if (requestedLocale && !member.locale) {
          await prisma.member.update({
            where: { id: member.id },
            data: { locale: requestedLocale },
          });
        }

        const rawToken = generateToken();
        const tokenHash = hashToken(rawToken);

        await prisma.magicLinkToken.create({
          data: {
            memberId: member.id,
            tokenHash,
            expiresAt: new Date(Date.now() + TOKEN_MINUTES * 60_000),
          },
        });

        const baseUrl = resolvePortalUrl(member.programId);
        const magicLinkUrl = `${baseUrl}/verify?token=${rawToken}`;

        // Fire and forget with locale in context
        void triggerMagicLinkEmail(member.id, member.programId, magicLinkUrl, effectiveLocale);
      } else if (ambiguous) {
        // Same generic response as an unknown email — never reveal that the email
        // is shared across programs, and never send a link to a guessed program.
        request.log.warn(
          { email },
          "Magic link email matches multiple programs; not sending a link",
        );
      } else {
        // No-op for non-existent emails: prevent enumeration
        request.log.info({ email }, "Magic link requested for unknown email");
      }

      return reply.status(200).send({ ok: true });
    },
  );

  /** POST /auth/verify-magic-link — validate token, create session */
  app.post("/auth/verify-magic-link", async (request, reply) => {
    const { token } = verifySchema.parse(request.body);
    const tokenHash = hashToken(token);

    const record = await prisma.magicLinkToken.findFirst({
      where: {
        tokenHash,
        consumedAt: null,
        expiresAt: { gt: new Date() },
      },
      include: { member: true },
    });

    if (!record) {
      throw new LoyaltyError("INVALID_TOKEN", 401);
    }

    // Atomic: mark as consumed
    await prisma.magicLinkToken.update({
      where: { id: record.id },
      data: { consumedAt: new Date() },
    });

    const session = await lucia.createSession(record.memberId, {});

    const cookie = lucia.createSessionCookie(session.id);
    void reply.header("Set-Cookie", cookie.serialize());

    return reply.send({
      data: {
        sessionId: session.id,
        expiresAt: session.expiresAt,
        member: {
          id: record.member.id,
          email: record.member.email,
          phone: record.member.phone,
          firstName: record.member.firstName,
          lastName: record.member.lastName,
          programId: record.member.programId,
          joinedAt: record.member.joinedAt,
        },
      },
    });
  });

  /** POST /auth/logout — invalidate current session */
  app.post("/auth/logout", async (request, reply) => {
    const cookieHeader = request.headers.cookie;
    if (cookieHeader) {
      const sessionId = lucia.readSessionCookie(cookieHeader);
      if (sessionId) {
        await lucia.invalidateSession(sessionId);
      }
    }

    const blankCookie = lucia.createBlankSessionCookie();
    void reply.header("Set-Cookie", blankCookie.serialize());

    return reply.send({ ok: true });
  });

  /** GET /auth/me — return the currently authenticated member */
  app.get("/auth/me", async (request, reply) => {
    const cookieHeader = request.headers.cookie;
    if (!cookieHeader) {
      throw new LoyaltyError("UNAUTHORIZED", 401);
    }

    const sessionId = lucia.readSessionCookie(cookieHeader);
    if (!sessionId) {
      throw new LoyaltyError("UNAUTHORIZED", 401);
    }

    const { session, user } = await lucia.validateSession(sessionId);
    if (!user) {
      const blankCookie = lucia.createBlankSessionCookie();
      void reply.header("Set-Cookie", blankCookie.serialize());
      throw new LoyaltyError("UNAUTHORIZED", 401);
    }

    // Sliding expiration: refresh cookie if session is fresh (close to expiry)
    if (session.fresh) {
      const freshCookie = lucia.createSessionCookie(session.id);
      void reply.header("Set-Cookie", freshCookie.serialize());
    }

    const member = await withProgramContext(user.programId, () =>
      prisma.member.findUnique({
        where: { id: user.id },
        include: { program: { select: { defaultLocale: true, supportedLocales: true } } },
      }),
    );

    return reply.send({
      data: {
        id: member?.id,
        email: member?.email,
        phone: member?.phone,
        firstName: member?.firstName,
        lastName: member?.lastName,
        joinedAt: member?.joinedAt,
        programId: member?.programId,
        locale: member?.locale ?? null,
        program: member?.program
          ? {
              defaultLocale: member.program.defaultLocale,
              supportedLocales: member.program.supportedLocales,
            }
          : null,
      },
    });
  });

  done();
}
