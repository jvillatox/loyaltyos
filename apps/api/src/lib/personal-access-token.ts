import { createHash, randomBytes } from "node:crypto";

export const PAT_PREFIX = "lopat_";
export const PAT_TOKEN_BYTES = 32;
export const MAX_TOKEN_DAYS = 90;
export const API_KEY_PREFIX = "loak_";
export const API_KEY_BYTES = 32;

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function toBase62(bytes: Buffer): string {
  let value = BigInt(`0x${bytes.toString("hex")}`);
  if (value === 0n) {
    return BASE62.charAt(0);
  }
  let out = "";
  while (value > 0n) {
    out = BASE62.charAt(Number(value % 62n)) + out;
    value /= 62n;
  }
  return out;
}

/** SHA-256 hex of the full token. Only the hash is ever persisted. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Short, non-identifying prefix for an API key: at most one quarter of the key's
 * length, capped at 8 characters. Mirrors the migration's
 * `left(key, LEAST(8, length(key) / 4))`.
 */
export function apiKeyPrefix(key: string): string {
  return key.slice(0, Math.min(8, Math.floor(key.length / 4)));
}

/**
 * Generate an opaque, base62-encoded secret token with a caller-supplied prefix.
 * Returns the plaintext token (shown to the caller exactly once), its SHA-256
 * hash (the only value persisted), and a short identifying prefix of the secret
 * portion (the first 8 base62 characters).
 */
export function generateOpaqueToken(
  prefix: string,
  bytes: number,
): { token: string; tokenHash: string; prefix: string } {
  const secret = toBase62(randomBytes(bytes));
  const token = `${prefix}${secret}`;
  return { token, tokenHash: hashToken(token), prefix: secret.slice(0, 8) };
}

/** Generate a new personal access token (see {@link generateOpaqueToken}). */
export function generateToken(): { token: string; tokenHash: string; prefix: string } {
  return generateOpaqueToken(PAT_PREFIX, PAT_TOKEN_BYTES);
}

/**
 * Generate a new API key (see {@link generateOpaqueToken}). The stored prefix is
 * the first characters of the full key (mirroring the migration's
 * `left(key, LEAST(8, length(key) / 4))`), not the secret's own leading slice.
 */
export function generateApiKey(): { token: string; tokenHash: string; prefix: string } {
  const { token, tokenHash } = generateOpaqueToken(API_KEY_PREFIX, API_KEY_BYTES);
  return { token, tokenHash, prefix: apiKeyPrefix(token) };
}
