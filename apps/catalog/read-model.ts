import type { Pool } from 'pg';
import type { Received, Rejected } from '../../libs/common/bus';
import { runWithCorrelation } from '../../libs/common/context';
import { isPoison, Poison } from '../../libs/common/dead-letter';
import { log } from '../../libs/common/logger';
import { envelopeSchema, Id } from '../../libs/contracts';

export interface Product {
  product_id: string;
  name: string;
  available: number;
}

const STOCK_TYPES = ['stock.reset', 'stock.reserved', 'stock.released'] as const;
type StockEvent = ReturnType<typeof parseStockEvent>;

function parseStockEvent(value: string) {
  try {
    const raw = JSON.parse(value);
    const type = STOCK_TYPES.find((t) => t === raw.type);
    if (!type) throw new Error(`unexpected type ${raw.type}`);
    const event = envelopeSchema(type).parse(raw);
    const [storeId, productId] = event.aggregate_id.split(':');
    if (!Id.safeParse(storeId).success || !Id.safeParse(productId).success) throw new Error('bad aggregate_id');
    return event;
  } catch (err) {
    throw new Poison((err as Error).message);
  }
}

export class ReadModel {
  constructor(
    private readonly db: Pool,
    private readonly changed: (storeId: string) => void = () => {},
  ) {}

  /**
   * Applies one stock event. Events carry the absolute stock and a version, so duplicates,
   * replays and old events change nothing. Throws Poison for a message that is not a stock event.
   */
  async apply(value: string): Promise<boolean> {
    return this.write(parseStockEvent(value));
  }

  /**
   * Applies a batch, writing each product once: only its newest version matters, so a backlog of a
   * thousand events for one hot product is one write.
   */
  async applyMany(records: Received[]): Promise<Rejected[]> {
    const rejected: Rejected[] = [];
    const newest = new Map<string, { event: StockEvent; record: Received }>();
    for (const record of records) {
      try {
        const event = parseStockEvent(record.value);
        const held = newest.get(event.aggregate_id);
        if (!held || held.event.aggregate_version < event.aggregate_version) newest.set(event.aggregate_id, { event, record });
      } catch (err) {
        if (!isPoison(err)) throw err;
        rejected.push({ record, reason: (err as Error).message.slice(0, 500) });
      }
    }
    for (const { event, record } of newest.values()) {
      try {
        await this.write(event);
      } catch (err) {
        if (!isPoison(err)) throw err;
        rejected.push({ record, reason: (err as Error).message.slice(0, 500) });
      }
    }
    return rejected;
  }

  private async write(event: StockEvent): Promise<boolean> {
    const [storeId, productId] = event.aggregate_id.split(':');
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
