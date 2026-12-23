import type { Pool } from 'pg';
import { createBus } from './bus';
import { envInt } from './config';
import { OutboxRelay } from './outbox-relay';
import { startWorker } from './worker';

/** The relay a service runs for its own outbox. Returns the stop function. */
export function startRelay(db: Pool, schema: 'inventory' | 'checkout'): () => Promise<void> {
  const interval = envInt('WORKER_INTERVAL_MS', 500) && envInt('RELAY_INTERVAL_MS', 100);
  if (!interval) return async () => {};
  const bus = createBus();
  const relay = new OutboxRelay(db, bus, schema);
  const stop = startWorker(`${schema}-relay`, interval, () => relay.drain());
  return async () => {
    await stop();
    await bus.close();
  };
}
