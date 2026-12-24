/** Times are read and written in IST (UTC+05:30), which has no daylight saving. */
const OFFSET_MS = 5.5 * 3600_000;

export const toIst = (ms: number): string => new Date(ms + OFFSET_MS).toISOString().replace('T', ' ').slice(0, 23) + ' IST';

/**
 * Accepts "20:03" (the latest such time), "2026-12-24 20:03[:00]" (IST), or any ISO time
 * that names its own offset. Returns epoch milliseconds.
 */
export function parseTime(text: string, now = Date.now()): number {
  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text.trim());
  if (clock) {
    const [, h, m, s = '0'] = clock;
    if (+h > 23 || +m > 59 || +s > 59) throw new Error(`Not a time: ${text}`);
    const today = new Date(now + OFFSET_MS);
    const at = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), +h, +m, +s) - OFFSET_MS;
    return at > now ? at - 24 * 3600_000 : at;
  }
  const iso = text.trim().replace(' ', 'T');
  const ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}+05:30`);
  if (!Number.isFinite(ms)) throw new Error(`Not a time: ${text}. Use HH:MM or YYYY-MM-DD HH:MM (IST).`);
  return ms;
}
