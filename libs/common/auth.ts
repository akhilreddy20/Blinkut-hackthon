import { createSecretKey, KeyObject } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from './config';

let built: { secret: string; key: KeyObject } | undefined;

/** Built once. Given plain text, jsonwebtoken first tries it as a public key and fails, on every call. */
function key(): KeyObject {
  const secret = env('AUTH_SECRET');
  if (built?.secret !== secret) built = { secret, key: createSecretKey(Buffer.from(secret)) };
  return built.key;
}

export const signUserToken = (userId: string): string =>
  jwt.sign({}, key(), { algorithm: 'HS256', subject: userId, expiresIn: '6h' });

/** Returns the user id, or null for any invalid, expired or unsigned token. */
export function verifyUserToken(token: string): string | null {
  try {
    const claims = jwt.verify(token, key(), { algorithms: ['HS256'] });
    return typeof claims === 'object' && typeof claims.sub === 'string' ? claims.sub : null;
  } catch {
    return null;
  }
}
