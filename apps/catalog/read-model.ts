import type { Pool } from 'pg';
import { runWithCorrelation } from '../../libs/common/context';
import { log } from '../../libs/common/logger';
import { envelopeSchema, Id } from '../../libs/contracts';

export interface Product {
  product_id: string;
  name: string;
  available: number;
}

const STOCK_TYPES = ['stock.reset', 'stock.reserved', 'stock.released'] as const;

export class ReadModel {
  constructor(
    private readonly db: Pool,
    private readonly changed: (storeId: string) => void = () => {},
  ) {}

  /**
   * Applies one stock event. Events carry the absolute stock and a version, so duplicates,
   * replays and old events change nothing.
   */
  async apply(value: string): Promise<boolean> {
    let event;
    try {
      const raw = JSON.parse(value);
      const type = STOCK_TYPES.find((t) => t === raw.type);
      if (!type) throw new Error(`unexpected type ${raw.type}`);
      event = envelopeSchema(type).parse(raw);
    } catch (err) {
      // A malformed event would block its partition forever. The dead-letter queue is Phase 8.
      log.error({ err: (err as Error).message, value: value.slice(0, 500) }, 'skipping malformed stock event');
      return false;
    }
    const [storeId, productId] = event.aggregate_id.split(':');
    if (!Id.safeParse(storeId).success || !Id.safeParse(productId).success) return false;
    const applied = await this.put(storeId, productId, event.payload.available, event.aggregate_version);
    runWithCorrelation(event.correlation_id, () =>
      log.debug({ type: event.type, store_id: storeId, product_id: productId, applied }, 'stock event'),
    );
    return applied;
  }

  async put(storeId: string, productId: string, available: number, version: number): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `INSERT INTO catalog.products AS p (store_id, product_id, name, available, version)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (store_id, product_id) DO UPDATE SET available = $4, version = $5 WHERE p.version < $5`,
      [storeId, productId, `Product ${productId}`, available, version],
    );
    if (rowCount) this.changed(storeId);
    return rowCount === 1;
  }

  async list(storeId: string): Promise<Product[]> {
    const { rows } = await this.db.query<Product>(
      'SELECT product_id, name, available FROM catalog.products WHERE store_id = $1 ORDER BY product_id',
      [storeId],
    );
    return rows;
  }

  async clear(): Promise<void> {
    await this.db.query('DELETE FROM catalog.products');
  }
}
