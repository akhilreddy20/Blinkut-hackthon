import type { Pool } from 'pg';
import type { Metrics } from './metrics';

export function outboxMetrics(metrics: Metrics, db: Pool, schema: 'inventory' | 'checkout'): void {
  const pending = `FROM ${schema}.outbox WHERE published_at IS NULL`;
  metrics.gauge('outbox_pending', 'Events written but not yet published', ['outbox'], async () => [
    [{ outbox: schema }, Number((await db.query(`SELECT count(*) AS n ${pending}`)).rows[0].n)],
  ]);
  metrics.gauge('outbox_oldest_age_seconds', 'Outbox lag: age of the oldest unpublished event', ['outbox'], async () => {
    const { rows } = await db.query(
      `SELECT COALESCE(EXTRACT(EPOCH FROM now() - (envelope->>'occurred_at')::timestamptz), 0) AS age
       ${pending} ORDER BY id LIMIT 1`,
    );
    return [[{ outbox: schema }, Number(rows[0]?.age ?? 0)]];
  });
}
