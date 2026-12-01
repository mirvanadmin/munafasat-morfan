import { timingSafeEqual } from 'node:crypto';

export function hasValidBearerToken(header, expectedToken) {
  if (typeof header !== 'string' || typeof expectedToken !== 'string' || !expectedToken) return false;
  const match = /^Bearer (.+)$/i.exec(header);
  if (!match) return false;
  const supplied = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
