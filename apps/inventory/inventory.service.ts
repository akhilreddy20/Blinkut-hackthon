import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { correlationId } from '../../libs/common/context';
import { TOPICS } from '../../libs/contracts';
import type { Gate } from './gate';

export interface Item {
  storeId: string;
  productId: string;
}

export type ConfirmResult = { result: 'confirmed'; reservationId: string } | { result: 'sold_out' | 'not_found' | 'not_paying' };
export type PayingResult =
  | ({ result: 'paying'; qty: number } & Item)
  | ({ result: 'released'; qty: number } & Item)
  | { result: 'not_found' }
  | { result: 'conflict' };

const correlation = () => correlationId() ?? randomUUID();

/**
 * Releases one reservation and returns its stock in a single statement, so it happens
 * completely or not at all. `pick` must lock the row it selects.
 * Stock from an earlier eval run (old epoch) is not returned.
 */
const release = (pick: string) => `
WITH due AS (
  ${pick}
), r AS (
  UPDATE inventory.reservations x
  SET status = 'RELEASED', release_reason = $1::text, version = x.version + 1
  FROM due WHERE x.id = due.id
  RETURNING x.id, x.store_id, x.product_id, x.qty, x.epoch
), s AS (
  UPDATE inventory.stock k SET available = k.available + r.qty, version = k.version + 1
  FROM r WHERE k.store_id = r.store_id AND k.product_id = r.product_id AND k.epoch = r.epoch
  RETURNING k.store_id, k.product_id, k.available, k.version, r.id AS reservation_id, r.qty
), o AS (
  INSERT INTO inventory.outbox (event_id, topic, key, envelope)
  SELECT e.id, '${TOPICS.stock}', s.store_id || ':' || s.product_id,
    jsonb_build_object('event_id', e.id, 'type', 'stock.released', 'schema_version', 1,
      'aggregate_id', s.store_id || ':' || s.product_id, 'aggregate_version', s.version,
      'occurred_at', now(), 'correlation_id', $2::text,
      'payload', jsonb_build_object('available', s.available, 'reservation_id', s.reservation_id,
        'qty', s.qty, 'reason', $1::text))
  FROM s, LATERAL (SELECT gen_random_uuid() AS id) e
)
SELECT r.id, r.store_id AS "storeId", r.product_id AS "productId", s.available, s.version::int
FROM r LEFT JOIN s ON s.reservation_id = r.id`;

const RELEASE_EXPIRED = release(`SELECT id FROM inventory.reservations
  WHERE status IN ('HELD', 'PAYING') AND expires_at < now()
  ORDER BY expires_at LIMIT 1 FOR UPDATE SKIP LOCKED`);

const RELEASE_ONE = release(`SELECT id FROM inventory.reservations
  WHERE id = $3::uuid AND order_id = $4::uuid AND status = 'PAYING' FOR UPDATE`);

/** Conditional decrement, reservation and outbox row in one statement: one round trip on the hot row. */
const HOLD = `
WITH s AS (
  UPDATE inventory.stock SET available = available - $1::int, version = version + 1
  WHERE store_id = $2 AND product_id = $3 AND available >= $1::int
  RETURNING store_id, product_id, available, version, epoch
), r AS (
  INSERT INTO inventory.reservations (id, user_id, store_id, product_id, epoch, qty, status, expires_at)
  SELECT $4::uuid, $5::uuid, store_id, product_id, epoch, $1::int, 'HELD', now() + make_interval(secs => $7) FROM s
  RETURNING id
), o AS (
  INSERT INTO inventory.outbox (event_id, topic, key, envelope)
  SELECT e.id, '${TOPICS.stock}', s.store_id || ':' || s.product_id,
    jsonb_build_object('event_id', e.id, 'type', 'stock.reserved', 'schema_version', 1,
      'aggregate_id', s.store_id || ':' || s.product_id, 'aggregate_version', s.version,
      'occurred_at', now(), 'correlation_id', $6::text,
      'payload', jsonb_build_object('available', s.available, 'reservation_id', r.id, 'qty', $1::int))
  FROM s, r, LATERAL (SELECT gen_random_uuid() AS id) e
)
SELECT available, version::int FROM s`;

export class InventoryService {
  constructor(
    private readonly db: Pool,
    private readonly gate: Gate,
    private readonly holdSeconds = 120,
    private readonly paymentSeconds = 300,
  ) {}

  /** Returns the reservation id, or null when there is not enough stock. */
  async reserve(userId: string, item: Item, qty: number): Promise<string | null> {
    const { storeId, productId } = item;
    if (await this.gate.isSoldOut(storeId, productId)) return null;
    const id = randomUUID();
    const { rows } = await this.db.query(HOLD, [qty, storeId, productId, id, userId, correlation(), this.holdSeconds]);
    if (rows.length === 0) {
      // Close the gate again if the stock really is gone (its TTL may have lapsed).
      const stock = await this.db.query(
        'SELECT available, version::int FROM inventory.stock WHERE store_id = $1 AND product_id = $2',
        [storeId, productId],
      );
      if (stock.rows[0]?.available === 0) await this.gate.record(storeId, productId, stock.rows[0].version, 0);
      return null;
    }
    await this.gate.record(storeId, productId, rows[0].version, rows[0].available);
    return id;
  }

  /** HELD to PAYING with a new deadline. Repeating it for the same order succeeds. */
  async markPaying(reservationId: string, userId: string, orderId: string): Promise<PayingResult> {
    const columns = 'r.qty, r.store_id AS "storeId", r.product_id AS "productId"';
    const moved = await this.db.query(
      `UPDATE inventory.reservations r
       SET status = 'PAYING', order_id = $3, expires_at = now() + make_interval(secs => $4), version = r.version + 1
       FROM inventory.stock k
       WHERE r.id = $1 AND r.user_id = $2 AND r.status = 'HELD' AND r.expires_at > now()
         AND k.store_id = r.store_id AND k.product_id = r.product_id AND k.epoch = r.epoch
       RETURNING ${columns}`,
      [reservationId, userId, orderId, this.paymentSeconds],
    );
    if (moved.rows[0]) return { result: 'paying', ...moved.rows[0] };

    const { rows } = await this.db.query(
      `SELECT r.status, r.order_id, ${columns} FROM inventory.reservations r WHERE r.id = $1 AND r.user_id = $2`,
      [reservationId, userId],
    );
    const found = rows[0];
    if (!found) return { result: 'not_found' };
    if (found.order_id && found.order_id !== orderId) return { result: 'conflict' };
    if (found.status === 'PAYING' || found.status === 'CONFIRMED') {
      return { result: 'paying', qty: found.qty, storeId: found.storeId, productId: found.productId };
    }
    // RELEASED, or HELD past its deadline or from an earlier eval run.
    return { result: 'released', qty: found.qty, storeId: found.storeId, productId: found.productId };
  }

  /** Payment failed: give the stock back. Safe to repeat. */
  async releaseForOrder(reservationId: string, orderId: string): Promise<boolean> {
    const { rows } = await this.db.query(RELEASE_ONE, ['payment_failed', correlation(), reservationId, orderId]);
    if (rows[0]?.version) await this.gate.record(rows[0].storeId, rows[0].productId, rows[0].version, rows[0].available);
    return rows.length > 0;
  }

  /** One transaction per reservation, so stock rows are never held across a batch. */
  async sweepExpired(limit = 5000): Promise<number> {
    let released = 0;
    while (released < limit) {
      const { rows } = await this.db.query(RELEASE_EXPIRED, ['expired', randomUUID()]);
      if (rows.length === 0) break;
      released += 1;
      if (rows[0].version) await this.gate.record(rows[0].storeId, rows[0].productId, rows[0].version, rows[0].available);
    }
    return released;
  }

  /**
   * Payment succeeded. If the reservation was released in the meantime, take the stock
   * again under the same transaction, or report sold_out so the caller refunds.
   */
  async confirm(reservationId: string, orderId: string): Promise<ConfirmResult> {
    let gateUpdate: { item: Item; version: number; available: number } | undefined;
    const outcome = await this.transaction<ConfirmResult>(async (tx) => {
      // Locking the reservation first makes repeated and concurrent confirms take turns.
      const { rows } = await tx.query(
        `SELECT id, user_id, store_id, product_id, qty, epoch, status FROM inventory.reservations
         WHERE id = $1 AND order_id = $2 FOR UPDATE`,
        [reservationId, orderId],
      );
      const r = rows[0];
      if (!r) return { result: 'not_found' };
      if (r.status === 'CONFIRMED') return { result: 'confirmed', reservationId: r.id };
      if (r.status === 'HELD') return { result: 'not_paying' };

      const current = await tx.query(
        'SELECT 1 FROM inventory.stock WHERE store_id = $1 AND product_id = $2 AND epoch = $3',
        [r.store_id, r.product_id, r.epoch],
      );
      if (!current.rowCount) return { result: 'sold_out' };

      if (r.status === 'PAYING') {
        const done = await tx.query(
          `UPDATE inventory.reservations SET status = 'CONFIRMED', version = version + 1
           WHERE id = $1 AND status = 'PAYING' RETURNING version`,
          [r.id],
        );
        await this.emitConfirmed(tx, r, r.id, orderId, done.rows[0].version);
        return { result: 'confirmed', reservationId: r.id };
      }

      const replaced = await tx.query('SELECT id FROM inventory.reservations WHERE replaces_id = $1', [r.id]);
      if (replaced.rows[0]) return { result: 'confirmed', reservationId: replaced.rows[0].id };

      const stock = await tx.query(
        `UPDATE inventory.stock SET available = available - $1, version = version + 1
         WHERE store_id = $2 AND product_id = $3 AND epoch = $4 AND available >= $1
         RETURNING available, version::int`,
        [r.qty, r.store_id, r.product_id, r.epoch],
      );
      if (!stock.rows[0]) return { result: 'sold_out' };
      const { available, version } = stock.rows[0];
      const id = randomUUID();
      await tx.query(
        `INSERT INTO inventory.reservations
           (id, user_id, store_id, product_id, epoch, qty, status, order_id, replaces_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'CONFIRMED', $7, $8, now())`,
        [id, r.user_id, r.store_id, r.product_id, r.epoch, r.qty, orderId, r.id],
      );
      const key = `${r.store_id}:${r.product_id}`;
      await this.emit(tx, TOPICS.stock, key, 'stock.reserved', key, version, { available, reservation_id: id, qty: r.qty });
      await this.emitConfirmed(tx, r, id, orderId, 1);
      gateUpdate = { item: { storeId: r.store_id, productId: r.product_id }, version, available };
      return { result: 'confirmed', reservationId: id };
    });
    if (gateUpdate) {
      const { item, version, available } = gateUpdate;
      await this.gate.record(item.storeId, item.productId, version, available);
    }
    return outcome;
  }

  /**
   * Eval setup. The epoch moves so old holds can never touch the new stock; the version
   * only ever goes up, so a delayed event from an earlier run is ignored by readers.
   */
  async reset({ storeId, productId }: Item, stock: number): Promise<{ version: number; epoch: number }> {
    const key = `${storeId}:${productId}`;
    const state = await this.transaction(async (tx) => {
      const { rows } = await tx.query(
        `INSERT INTO inventory.stock AS k (store_id, product_id, seeded, available) VALUES ($1, $2, $3, $3)
         ON CONFLICT (store_id, product_id) DO UPDATE
           SET seeded = $3, available = $3, version = k.version + 1, epoch = k.epoch + 1
         RETURNING version::int, epoch`,
        [storeId, productId, stock],
      );
      const { version, epoch } = rows[0];
      await this.emit(tx, TOPICS.stock, key, 'stock.reset', key, version, { available: stock, seeded: stock, epoch });
      return { version: version as number, epoch: epoch as number };
    });
    // A separate transaction: holding the stock row while locking reservations could deadlock.
    await this.db.query(
      `UPDATE inventory.reservations SET status = 'RELEASED', release_reason = 'reset', version = version + 1
       WHERE store_id = $1 AND product_id = $2 AND epoch < $3 AND status IN ('HELD', 'PAYING')`,
      [storeId, productId, state.epoch],
    );
    await this.gate.record(storeId, productId, state.version, stock);
    return state;
  }

  private emitConfirmed(
    tx: PoolClient,
    r: { store_id: string; product_id: string; qty: number },
    reservationId: string,
    orderId: string,
    version: number,
  ) {
    return this.emit(tx, TOPICS.reservations, `${r.store_id}:${r.product_id}`, 'reservation.confirmed', reservationId, version, {
      reservation_id: reservationId,
      order_id: orderId,
      store_id: r.store_id,
      product_id: r.product_id,
      qty: r.qty,
    });
  }

  private async emit(
    tx: PoolClient,
    topic: string,
    key: string,
    type: string,
    aggregateId: string,
    version: number,
    payload: object,
  ): Promise<void> {
    const eventId = randomUUID();
    const envelope = {
      event_id: eventId,
      type,
      schema_version: 1,
      aggregate_id: aggregateId,
      aggregate_version: version,
      occurred_at: new Date().toISOString(),
      correlation_id: correlation(),
      payload,
    };
    await tx.query('INSERT INTO inventory.outbox (event_id, topic, key, envelope) VALUES ($1, $2, $3, $4)', [
      eventId,
      topic,
      key,
      envelope,
    ]);
  }

  private async transaction<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
    const tx = await this.db.connect();
    let broken: Error | undefined;
    try {
      await tx.query('BEGIN');
      const result = await work(tx);
      await tx.query('COMMIT');
      return result;
    } catch (err) {
      await tx.query('ROLLBACK').catch((e: Error) => (broken = e));
      throw err;
    } finally {
      tx.release(broken);
    }
  }
}
