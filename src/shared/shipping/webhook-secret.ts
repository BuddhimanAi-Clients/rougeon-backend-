import { timingSafeEqual } from 'node:crypto';

/** Compares in constant time so the secret cannot be guessed from response timing. */
export function webhookSecretMatches(supplied: string | undefined, expected: string | undefined) {
  if (!expected || !supplied) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
