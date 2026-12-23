import { createHmac, timingSafeEqual } from 'node:crypto';

export const TOLERANCE_SECONDS = 300;

const mac = (secret: string, t: string, body: Buffer) =>
  createHmac('sha256', secret).update(`${t}.`).update(body).digest();

export const signWebhook = (secret: string, body: Buffer, t = Math.floor(Date.now() / 1000)): string =>
  `t=${t},v1=${mac(secret, String(t), body).toString('hex')}`;

/** Checked over the raw bytes, compared in constant time, and refused outside the time window. */
export function verifyWebhook(secret: string, header: string | undefined, body: Buffer, now = Date.now() / 1000): boolean {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/i.exec(header ?? '');
  if (!match) return false;
  const [, t, signature] = match;
  if (Math.abs(now - Number(t)) > TOLERANCE_SECONDS) return false;
  return timingSafeEqual(Buffer.from(signature, 'hex'), mac(secret, t, body));
}
