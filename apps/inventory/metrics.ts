import type { Pool } from 'pg';
import type { Metrics } from '../../libs/common/metrics';
import { outboxMetrics } from '../../libs/common/outbox-metrics';

/**
 * Checked against the source of truth, in one statement so both sides are one snapshot.
 * Both numbers must always be zero.
 */
const INVARIANT = `
SELECT COALESCE(SUM(GREATEST(COALESCE(t.taken, 0) - k.seeded, 0)), 0) AS oversold,
       COALESCE(SUM(ABS(k.seeded - k.available - COALESCE(t.taken, 0))), 0) AS drift
FROM inventory.stock k
LEFT JOIN (
  SELECT store_id, product_id, epoch, SUM(qty) AS taken
  FROM inventory.reservations WHERE status IN ('HELD', 'PAYING', 'CONFIRMED')
  GROUP BY store_id, product_id, epoch
) t USING (store_id, product_id, epoch)`;

export function inventoryMetrics(metrics: Metrics, db: Pool): void {
  const check = async (column: 'oversold' | 'drift'): Promise<[Record<string, string>, number][]> => [
    [{}, Number((await db.query(INVARIANT)).rows[0][column])],
  ];
  metrics.gauge('inventory_oversold_units', 'Units promised beyond the seeded stock', [], () => check('oversold'));
  metrics.gauge('inventory_stock_drift_units', 'Difference between stock taken and live reservations', [], () => check('drift'));
  outboxMetrics(metrics, db, 'inventory');
}
