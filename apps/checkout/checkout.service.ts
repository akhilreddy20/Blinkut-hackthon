import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { correlationId, runWithCorrelation } from '../../libs/common/context';
import { log } from '../../libs/common/logger';
import { EventType, PaymentWebhook, TOPICS } from '../../libs/contracts';
import { InventoryClient, PaymentsClient } from './clients';

export interface Order {
  id: string;
  user_id: string;
  reservation_id: string;
  idempotency_key: string;
  request_hash: string;
  store_id: string | null;
  product_id: string | null;
  qty: number | null;
  amount_paise: string | null;
  status: 'PENDING' | 'PAYING' | 'CONFIRMED' | 'CANCELLED';
  refund_status: 'PENDING' | 'DONE' | null;
  payment_id: string | null;
  cancel_reason: string | null;
  correlation_id: string;
  version: number;
  locked_until: Date | null;
}

export type CheckoutResult =
  | { result: 'order'; order: Order }
  | { result: 'key_reused' | 'reservation_taken' | 'not_found' };

/**
 * A lease is the time it runs out, and that value is also the proof of holding it: every write by a
 * holder names it. In whole milliseconds, because that is all a JS Date can carry back.
 */
const LEASE = "date_trunc('milliseconds', now()) + interval '30 seconds'";
/** How long an event stays with the process that took it before a worker may try it again. */
const CLAIM_SECONDS = 10;

/** A write that named the lease and found no row means someone else holds the order now. */
const held = (row: Order | undefined): Order => {
  if (!row) throw new Error('lost the lease on the order');
  return row;
};

interface Move {
  from: Order['status'][];
  to: Order['status'];
  type: EventType;
  set?: Partial<Order> | Record<string, unknown>;
  refundWas?: 'PENDING';
  /** Hold on to the lease: more steps follow. Otherwise the same write gives it back. */
  keepLease?: boolean;
}

/**
 * The saga. Two rules keep it safe to crash, repeat and race:
 * every step is idempotent, and only the holder of an order's lease moves it.
 */
export class CheckoutService {
  constructor(
    private readonly db: Pool,
    private readonly inventory = new InventoryClient(),
    private readonly payments = new PaymentsClient(),
    private readonly defaultPricePaise = 9900,
  ) {}

  async checkout(userId: string, key: string, reservationId: string): Promise<CheckoutResult> {
    const hash = createHash('sha256').update(JSON.stringify({ reservation_id: reservationId })).digest('hex');
    // Born with its lease taken, so no worker can pick it up while this request drives it.
    const inserted = await this.db.query<Order>(
      `INSERT INTO checkout.orders (id, user_id, idempotency_key, request_hash, reservation_id, status, correlation_id, locked_until)
       VALUES ($1, $2, $3, $4, $5, 'PENDING', $6, ${LEASE})
       ON CONFLICT DO NOTHING RETURNING *`,
      [randomUUID(), userId, key, hash, reservationId, correlationId() ?? randomUUID()],
    );
    const order = inserted.rows[0];
    if (!order) {
      const { rows } = await this.db.query<Order>(
        'SELECT * FROM checkout.orders WHERE user_id = $1 AND idempotency_key = $2',
        [userId, key],
      );
      if (!rows[0]) return { result: 'reservation_taken' };
      return rows[0].request_hash === hash ? { result: 'order', order: rows[0] } : { result: 'key_reused' };
    }
    let current: Order | undefined;
    try {
      current = await this.holding(order, () => this.start(order));
    } catch (err) {
      // The order is stored; the reconciler finishes the job.
      log.warn({ err: (err as Error).message, order_id: order.id }, 'checkout left for the reconciler');
      current = await this.find(order.id);
    }
    return current ? { result: 'order', order: current } : { result: 'not_found' };
  }

  async get(orderId: string, userId: string): Promise<Order | undefined> {
    const order = await this.find(orderId);
    return order?.user_id === userId ? order : undefined;
  }

  /** PENDING to PAYING, then the charge. Caller holds the lease. Returns the order as it now stands, if it still exists. */
  private async start(order: Order): Promise<Order | undefined> {
    if (order.status === 'PENDING') {
      const reply = await this.inventory.markPaying(order.reservation_id, order.user_id, order.id);
      if (reply.result === 'not_found' || reply.result === 'conflict') {
        // Not this user's reservation: do not let the row block its real owner.
        await this.db.query("DELETE FROM checkout.orders WHERE id = $1 AND status = 'PENDING'", [order.id]);
        return undefined;
      }
      const price = await this.db.query(
        'SELECT unit_price_paise FROM checkout.prices WHERE store_id = $1 AND product_id = $2',
        [reply.store_id, reply.product_id],
      );
      const item = {
        store_id: reply.store_id,
        product_id: reply.product_id,
        qty: reply.qty,
        amount_paise: Number(price.rows[0]?.unit_price_paise ?? this.defaultPricePaise) * reply.qty,
      };
      if (reply.result === 'released') {
        const set = { ...item, cancel_reason: 'reservation_expired' };
        return this.transition(order, { from: ['PENDING'], to: 'CANCELLED', type: 'order.cancelled', set });
      }
      order = await this.transition(order, { from: ['PENDING'], to: 'PAYING', type: 'order.created', set: item, keepLease: true });
    }
    if (order.status !== 'PAYING' || order.payment_id) return order;
    const payment = await this.payments.charge(order.id, Number(order.amount_paise));
    const { rows } = await this.db.query<Order>(
      `UPDATE checkout.orders SET payment_id = $2, updated_at = now(), locked_until = NULL
       WHERE id = $1 AND locked_until = $3 RETURNING *`,
      [order.id, payment.id, order.locked_until],
    );
    return held(rows[0]);
  }

  // ---- Webhooks -----------------------------------------------------------------------------

  /**
   * Stores the verified event, already claimed for `applyStored`. Only after this returns may the
   * caller answer 2xx. If this process dies before applying it, a worker does once the claim lapses.
   */
  async receive(event: PaymentWebhook, raw: Buffer): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `INSERT INTO checkout.webhook_inbox (event_id, raw, attempts, next_attempt_at)
       VALUES ($1, $2, 1, now() + make_interval(secs => $3)) ON CONFLICT DO NOTHING`,
      [event.event_id, raw, CLAIM_SECONDS],
    );
    return rowCount === 1;
  }

  /** Takes up events nobody has finished: orders that were busy, failed attempts and crashes. */
  async processInbox(batch = 20): Promise<number> {
    const { rows } = await this.db.query<{ event_id: string; raw: Buffer }>(
      `UPDATE checkout.webhook_inbox SET attempts = attempts + 1, next_attempt_at = now() + make_interval(secs => $2)
       WHERE event_id IN (
         SELECT event_id FROM checkout.webhook_inbox
         WHERE processed_at IS NULL AND next_attempt_at <= now()
         ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING event_id, raw`,
      [batch, CLAIM_SECONDS],
    );
    await Promise.all(rows.map(({ event_id, raw }) => this.applyStored(event_id, raw)));
    return rows.length;
  }

  /** Applies an event this process has claimed. Never throws: what fails here is tried again later. */
  async applyStored(eventId: string, raw: Buffer): Promise<void> {
    try {
      const outcome = await this.apply(PaymentWebhook.parse(JSON.parse(raw.toString('utf8'))));
      if (outcome === 'busy') {
        await this.db.query(
          "UPDATE checkout.webhook_inbox SET next_attempt_at = now() + interval '200 milliseconds' WHERE event_id = $1",
          [eventId],
        );
        return;
      }
      await this.db.query('UPDATE checkout.webhook_inbox SET processed_at = now(), last_error = $2 WHERE event_id = $1', [
        eventId,
        outcome === 'done' ? null : outcome,
      ]);
    } catch (err) {
      log.warn({ err: (err as Error).message, event_id: eventId }, 'webhook not applied yet');
      await this.db
        .query('UPDATE checkout.webhook_inbox SET last_error = $2 WHERE event_id = $1', [eventId, (err as Error).message])
        .catch(() => {});
    }
  }

  private async apply(event: PaymentWebhook): Promise<'done' | 'busy' | 'unknown_order' | 'amount_mismatch'> {
    // A PENDING order has no amount to check against yet. It is left alone for the reconciler.
    const order = await this.lease(event.order_id, "AND status <> 'PENDING'");
    if (!order) return (await this.find(event.order_id)) ? 'busy' : 'unknown_order';
    const matches = Number(order.amount_paise) === event.amount_paise;
    if (!matches) log.error({ order_id: order.id, event_id: event.event_id }, 'webhook amount does not match the order');
    await this.holding(order, async () =>
      matches ? this.settle(order, event.type === 'payment.succeeded', event.payment_id) : undefined,
    );
    return matches ? 'done' : 'amount_mismatch';
  }

  /**
   * Applies the provider's verdict in any order and any number of times. Caller holds the lease.
   * Returns the order as last written, or nothing if there was nothing to do.
   */
  private async settle(order: Order, succeeded: boolean, paymentId: string): Promise<Order | undefined> {
    if (!succeeded) {
      // CONFIRMED never moves backwards, so a late "failed" after "succeeded" does nothing.
      if (order.status !== 'PAYING') return undefined;
      await this.inventory.release(order.reservation_id, order.id);
      const set = { cancel_reason: 'payment_failed', payment_id: paymentId };
      return this.transition(order, { from: ['PAYING'], to: 'CANCELLED', type: 'order.cancelled', set });
    }
    if (order.status === 'CONFIRMED' || order.status === 'PENDING' || order.refund_status) return undefined;

    // PAYING, or CANCELLED after an earlier "failed": Inventory re-reserves if it has to.
    if ((await this.inventory.confirm(order.reservation_id, order.id)) === 'confirmed') {
      const set = { payment_id: paymentId };
      return this.transition(order, { from: ['PAYING', 'CANCELLED'], to: 'CONFIRMED', type: 'order.confirmed', set });
    }
    const cancelled = await this.transition(order, {
      from: ['PAYING', 'CANCELLED'],
      to: 'CANCELLED',
      type: 'order.cancelled',
      set: { cancel_reason: 'sold_out_after_payment', refund_status: 'PENDING', payment_id: paymentId },
      keepLease: true,
    });
    return this.refund(cancelled);
  }

  private async refund(order: Order): Promise<Order> {
    await this.payments.refund(order.id, order.payment_id!);
    const set = { refund_status: 'DONE' };
    return this.transition(order, { from: ['CANCELLED'], to: 'CANCELLED', type: 'order.refunded', set, refundWas: 'PENDING' });
  }

  // ---- Reconciliation -----------------------------------------------------------------------

  /** Finishes whatever a crash, timeout or lost webhook left behind. */
  async reconcile(staleSeconds = 10, batch = 20): Promise<number> {
    const { rows } = await this.db.query<{ id: string }>(
      `SELECT id FROM checkout.orders
       WHERE (status IN ('PENDING', 'PAYING') OR refund_status = 'PENDING')
         AND updated_at <= now() - make_interval(secs => $1)
         AND (locked_until IS NULL OR locked_until < now())
       ORDER BY updated_at LIMIT $2`,
      [staleSeconds, batch],
    );
    for (const { id } of rows) {
      const order = await this.lease(id);
      if (!order) continue;
      try {
        await this.holding(order, () => this.recover(order));
      } catch (err) {
        runWithCorrelation(order.correlation_id, () =>
          log.warn({ err: (err as Error).message, order_id: id }, 'reconcile failed, will retry'),
        );
      }
    }
    return rows.length;
  }

  private async recover(order: Order): Promise<Order | undefined> {
    if (order.refund_status === 'PENDING') return this.refund(order);
    if (order.status === 'PAYING') {
      // Ask the provider first; charge again (same key) only if it has nothing.
      const payment = await this.payments.find(order.id);
      if (payment) {
        await this.db.query('UPDATE checkout.orders SET payment_id = $2 WHERE id = $1', [order.id, payment.id]);
        return payment.status === 'pending' ? undefined : this.settle(order, payment.status === 'succeeded', payment.id);
      }
      order = { ...order, payment_id: null };
    }
    return this.start(order);
  }

  // ---- Storage ------------------------------------------------------------------------------

  async find(orderId: string): Promise<Order | undefined> {
    return (await this.db.query<Order>('SELECT * FROM checkout.orders WHERE id = $1', [orderId])).rows[0];
  }

  private async lease(orderId: string, only = ''): Promise<Order | undefined> {
    const { rows } = await this.db.query<Order>(
      `UPDATE checkout.orders SET locked_until = ${LEASE}
       WHERE id = $1 AND (locked_until IS NULL OR locked_until < now()) ${only} RETURNING *`,
      [orderId],
    );
    return rows[0];
  }

  /**
   * Runs `work` for the holder of an order's lease. The last write in `work` normally gives the
   * lease back itself; if it did not, or it failed, that happens here. Touching the row also puts
   * it at the back of the reconciler's queue, so one stuck order cannot starve the rest.
   */
  private async holding(order: Order, work: () => Promise<Order | undefined>): Promise<Order | undefined> {
    let last: Order | undefined;
    try {
      return (last = await runWithCorrelation(order.correlation_id, work));
    } finally {
      if (!last || last.locked_until) {
        await this.db.query(
          'UPDATE checkout.orders SET locked_until = NULL, updated_at = now() WHERE id = $1 AND locked_until = $2',
          [order.id, order.locked_until],
        );
      }
    }
  }

  /**
   * Guarded status change and its outbox event in one statement: both happen or neither, in one
   * round trip. Throws if this caller no longer has the lease, so the work is tried again.
   */
  private async transition(order: Order, move: Move): Promise<Order> {
    const set = (move.set ?? {}) as Record<string, unknown>;
    // Column names come from this file only, never from a request.
    const columns = Object.keys(set);
    const { rows } = await this.db.query<Order>(
      `WITH o AS (
         UPDATE checkout.orders SET status = $2, version = version + 1, updated_at = now()
           ${move.keepLease ? '' : ', locked_until = NULL'}${columns.map((c, i) => `, ${c} = $${i + 6}`).join('')}
         WHERE id = $1 AND status = ANY($3) AND locked_until = $5 ${move.refundWas ? `AND refund_status = '${move.refundWas}'` : ''}
         RETURNING *
       ), e AS (
         INSERT INTO checkout.outbox (event_id, topic, key, envelope)
         SELECT n.id, '${TOPICS.orders}', o.store_id || ':' || o.product_id,
           jsonb_build_object('event_id', n.id, 'type', $4::text, 'schema_version', 1,
             'aggregate_id', o.id, 'aggregate_version', o.version,
             'occurred_at', now(), 'correlation_id', o.correlation_id,
             'payload', jsonb_build_object('order_id', o.id, 'reservation_id', o.reservation_id, 'user_id', o.user_id,
               'store_id', o.store_id, 'product_id', o.product_id, 'qty', o.qty, 'amount_paise', o.amount_paise)
               || CASE $4::text WHEN 'order.cancelled' THEN jsonb_build_object('reason', o.cancel_reason) ELSE '{}' END)
         FROM o, LATERAL (SELECT gen_random_uuid() AS id) n
       )
       SELECT * FROM o`,
      [order.id, move.to, move.from, move.type, order.locked_until, ...columns.map((c) => set[c])],
    );
    const o = held(rows[0]);
    runWithCorrelation(o.correlation_id, () =>
      log.info(
        { order_id: o.id, reservation_id: o.reservation_id, status: o.status, event: move.type, reason: o.cancel_reason ?? undefined },
        'order changed',
      ),
    );
    return o;
  }
}
