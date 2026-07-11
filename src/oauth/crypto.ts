import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** URL-safe random secret. 32 bytes = 256 bits of entropy. */
export function randomToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

/**
 * Tokens are stored only as SHA-256 digests so a leaked DynamoDB table
 * cannot be replayed against the server.
 */
export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(sha256(a), 'hex');
  const bufB = Buffer.from(sha256(b), 'hex');
  return timingSafeEqual(bufA, bufB);
}

/** PKCE S256: BASE64URL(SHA256(code_verifier)) must equal the stored challenge. */
export function verifyPkce(codeVerifier: string, codeChallenge: string): boolean {
  const computed = createHash('sha256').update(codeVerifier).digest('base64url');
  return computed.length === codeChallenge.length && safeEqual(computed, codeChallenge);
}
