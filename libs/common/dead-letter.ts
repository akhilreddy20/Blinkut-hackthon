import type { Received, Rejected } from './bus';
import type { Metrics } from './metrics';

/** A message that can never be processed as it is: trying again would only block its partition. */
export class Poison extends Error {}

/**
 * Only faults in the message itself count: ours, or Postgres refusing the data (SQLSTATE classes 22
 * and 23). A database or broker that is away is not one, so an outage cannot empty a topic into the
 * dead-letter queue.
 */
export const isPoison = (err: unknown): boolean =>
  err instanceof Poison || /^(22|23)[0-9A-Z]{3}$/.test((err as { code?: string }).code ?? '');

/** Handles records in order, setting the hopeless ones aside. Any other failure is thrown, so they come again. */
export async function each(records: Received[], handle: (value: string) => Promise<unknown>): Promise<Rejected[]> {
  const rejected: Rejected[] = [];
  for (const record of records) {
    try {
      await handle(record.value);
    } catch (err) {
      if (!isPoison(err)) throw err;
      rejected.push({ record, reason: (err as Error).message.slice(0, 500) });
    }
  }
  return rejected;
}

/** Counts what a consumer group set aside. */
export function countDeadLetters(
  metrics: Metrics,
  group: string,
  handler: (records: Received[]) => Promise<Rejected[]>,
): (records: Received[]) => Promise<Rejected[]> {
  const total = metrics.counter('dead_letters_total', 'Messages moved to the dead-letter queue', ['group']);
  return async (records) => {
    const rejected = await handler(records);
    if (rejected.length) total.inc({ group }, rejected.length);
    return rejected;
  };
}
