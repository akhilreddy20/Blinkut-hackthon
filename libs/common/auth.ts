import jwt from 'jsonwebtoken';
import { env } from './config';

export const signUserToken = (userId: string): string =>
  jwt.sign({}, env('AUTH_SECRET'), { algorithm: 'HS256', subject: userId, expiresIn: '6h' });

/** Returns the user id, or null for any invalid, expired or unsigned token. */
export function verifyUserToken(token: string): string | null {
  try {
    const claims = jwt.verify(token, env('AUTH_SECRET'), { algorithms: ['HS256'] });
    return typeof claims === 'object' && typeof claims.sub === 'string' ? claims.sub : null;
  } catch {
    return null;
  }
}
