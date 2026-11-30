import type { FastifyRequest } from "fastify";

import { MEMBER_TOKEN_PREFIX } from "./member-session-token.js";
import { hashToken, PAT_PREFIX } from "./personal-access-token.js";

// Rate-limit key derived from the requester's credential, so one token (or API
// key) cannot be used to bypass the limit of another. Falls back to the socket
// address when no credential is present. Extracted from app.ts so the keying is
// unit-testable without firing 1000 requests.
export function buildRateLimitKey(req: FastifyRequest): string {
  const apiKey = req.headers["x-api-key"] as string | undefined;
  if (apiKey) {
    return hashToken(apiKey);
  }
  const authorization = req.headers.authorization;
  const bearer = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  if (bearer.startsWith(PAT_PREFIX)) {
    return hashToken(bearer);
  }
  if (bearer.startsWith(MEMBER_TOKEN_PREFIX)) {
    return hashToken(bearer);
  }
  return req.ip;
}
