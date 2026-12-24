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
}

export type CheckoutResult =
  | { result: 'order'; order: Order }
  | { result: 'key_reused' | 'reservation_taken' | 'not_found' };

const LEASE_SECONDS = 30;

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
       VALUES ($1, $2, $3, $4, $5, 'PENDING', $6, now() + make_interval(secs => $7))
       ON CONFLICT DO NOTHING RETURNING *`,
      [randomUUID(), userId, key, hash, reservationId, correlationId() ?? randomUUID(), LEASE_SECONDS],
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
    try {
      await this.start(order);
    } catch (err) {
      // The order is stored; the reconciler finishes the job.
      log.warn({ err: (err as Error).message, order_id: order.id }, 'checkout left for the reconciler');
    } finally {
      await this.release(order.id);
    }
    const current = await this.find(order.id);
    return current ? { result: 'order', order: current } : { result: 'not_found' };
  }

  async get(orderId: string, userId: string): Promise<Order | undefined> {
    const order = await this.find(orderId);
    return order?.user_id === userId ? order : undefined;
  }

  /** PENDING to PAYING, then the charge. Caller holds the lease. */
  private async start(order: Order): Promise<void> {
    if (order.status === 'PENDING') {
      const reply = await this.inventory.markPaying(order.reservation_id, order.user_id, order.id);
      if (reply.result === 'not_found' || reply.result === 'conflict') {
        // Not this user's reservation: do not let the row block its real owner.
        await this.db.query("DELETE FROM checkout.orders WHERE id = $1 AND status = 'PENDING'", [order.id]);
        return;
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
        await this.transition(order.id, ['PENDING'], 'CANCELLED', 'order.cancelled', {
          ...item,
          cancel_reason: 'reservation_expired',
        });
        return;
      }
      const moved = await this.transition(order.id, ['PENDING'], 'PAYING', 'order.created', item);
      if (!moved) return;
      order = moved;
    }
    if (order.status === 'PAYING' && !order.payment_id) {
      const payment = await this.payments.charge(order.id, Number(order.amount_paise));
      await this.db.query('UPDATE checkout.orders SET payment_id = $2, updated_at = now() WHERE id = $1', [order.id, payment.id]);
    }
  }

  // ---- Webhooks -----------------------------------------------------------------------------

  /** Stores the verified event. Only after this returns may the caller answer 2xx. */
  async receive(event: PaymentWebhook, raw: Buffer): Promise<boolean> {
    const { rowCount } = await this.db.query(
      'INSERT INTO checkout.webhook_inbox (event_id, raw) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [event.event_id, raw],
    );
    return rowCount === 1;
  }

  async processInbox(batch = 20): Promise<number> {
    const { rows } = await this.db.query<{ event_id: string; raw: Buffer }>(
      `UPDATE checkout.webhook_inbox SET attempts = attempts + 1, next_attempt_at = now() + interval '10 seconds'
       WHERE event_id IN (
         SELECT event_id FROM checkout.webhook_inbox
         WHERE processed_at IS NULL AND next_attempt_at <= now()
         ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING event_id, raw`,
      [batch],
    );
    await Promise.all(
      rows.map(async ({ event_id, raw }) => {
        try {
          const event = PaymentWebhook.parse(JSON.parse(raw.toString('utf8')));
          const outcome = await this.apply(event);
          if (outcome === 'busy') {
            await this.db.query(
              "UPDATE checkout.webhook_inbox SET next_attempt_at = now() + interval '200 milliseconds' WHERE event_id = $1",
              [event_id],
            );
            return;
          }
          await this.db.query('UPDATE checkout.webhook_inbox SET processed_at = now(), last_error = $2 WHERE event_id = $1', [
            event_id,
            outcome === 'done' ? null : outcome,
          ]);
        } catch (err) {
          log.warn({ err: (err as Error).message, event_id }, 'webhook not applied yet');
          await this.db.query('UPDATE checkout.webhook_inbox SET last_error = $2 WHERE event_id = $1', [
            event_id,
            (err as Error).message,
          ]);
        }
      }),
    );
    return rows.length;
  }

  private async apply(event: PaymentWebhook): Promise<'done' | 'busy' | 'unknown_order' | 'amount_mismatch'> {
    const found = await this.find(event.order_id);
    if (!found) return 'unknown_order';
    if (found.amount_paise === null) return 'busy';
    if (Number(found.amount_paise) !== event.amount_paise) {
      log.error({ order_id: found.id, event_id: event.event_id }, 'webhook amount does not match the order');
      return 'amount_mismatch';
    }
    const order = await this.lease(found.id);
    if (!order) return 'busy';
    try {
      await runWithCorrelation(order.correlation_id, () =>
        this.settle(order, event.type === 'payment.succeeded', event.payment_id),
      );
      return 'done';
    } finally {
      await this.release(order.id);
    }
  }

  /** Applies the provider's verdict in any order and any number of times. Caller holds the lease. */
  private async settle(order: Order, succeeded: boolean, paymentId: string): Promise<void> {
    if (!succeeded) {
      // CONFIRMED never moves backwards, so a late "failed" after "succeeded" does nothing.
      if (order.status !== 'PAYING') return;
      await this.inventory.release(order.reservation_id, order.id);
      await this.transition(order.id, ['PAYING'], 'CANCELLED', 'order.cancelled', {
        cancel_reason: 'payment_failed',
        payment_id: paymentId,
      });
      return;
    }
    if (order.status === 'CONFIRMED' || order.status === 'PENDING' || order.refund_status) return;

    // PAYING, or CANCELLED after an earlier "failed": Inventory re-reserves if it has to.
    if ((await this.inventory.confirm(order.reservation_id, order.id)) === 'confirmed') {
      await this.transition(order.id, ['PAYING', 'CANCELLED'], 'CONFIRMED', 'order.confirmed', { payment_id: paymentId });
      return;
    }
    const cancelled = await this.transition(order.id, ['PAYING', 'CANCELLED'], 'CANCELLED', 'order.cancelled', {
      cancel_reason: 'sold_out_after_payment',
      refund_status: 'PENDING',
      payment_id: paymentId,
    });
    if (cancelled) await this.refund(cancelled);
  }

  private async refund(order: Order): Promise<void> {
    await this.payments.refund(order.id, order.payment_id!);
    await this.transition(order.id, ['CANCELLED'], 'CANCELLED', 'order.refunded', { refund_status: 'DONE' }, 'PENDING');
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
        await runWithCorrelation(order.correlation_id, async () => {
          try {
            await this.recover(order);
          } catch (err) {
            log.warn({ err: (err as Error).message, order_id: id }, 'reconcile failed, will retry');
          }
        });
      } finally {
        // Touching the row puts it at the back of the queue, so one stuck order cannot starve the rest.
        await this.db.query('UPDATE checkout.orders SET updated_at = now(), locked_until = NULL WHERE id = $1', [id]);
      }
    }
    return rows.length;
  }

  private async recover(order: Order): Promise<void> {
    if (order.refund_status === 'PENDING') return this.refund(order);
    if (order.status === 'PAYING') {
      // Ask the provider first; charge again (same key) only if it has nothing.
      const payment = await this.payments.find(order.id);
      if (payment) {
        await this.db.query('UPDATE checkout.orders SET payment_id = $2 WHERE id = $1', [order.id, payment.id]);
        if (payment.status !== 'pending') await this.settle(order, payment.status === 'succeeded', payment.id);
        return;
      }
      order = { ...order, payment_id: null };
    }
    await this.start(order);
  }

  // ---- Storage ------------------------------------------------------------------------------

  async find(orderId: string): Promise<Order | undefined> {
    return (await this.db.query<Order>('SELECT * FROM checkout.orders WHERE id = $1', [orderId])).rows[0];
  }

  private async lease(orderId: string): Promise<Order | undefined> {
    const { rows } = await this.db.query<Order>(
      `UPDATE checkout.orders SET locked_until = now() + make_interval(secs => $2)
       WHERE id = $1 AND (locked_until IS NULL OR locked_until < now()) RETURNING *`,
      [orderId, LEASE_SECONDS],
    );
    return rows[0];
  }

  private release(orderId: string) {
    return this.db.query('UPDATE checkout.orders SET locked_until = NULL WHERE id = $1', [orderId]);
  }

  /** Guarded status change and its outbox event in one transaction. */
  private async transition(
    orderId: string,
    from: Order['status'][],
    to: Order['status'],
    type: EventType,
    set: Partial<Order> | Record<string, unknown> = {},
    refundWas?: 'PENDING',
  ): Promise<Order | undefined> {
    // Column names come from this file only, never from a request.
    const columns = Object.keys(set);
    const assignments = columns.map((c, i) => `, ${c} = $${i + 4}`).join('');
    const guard = refundWas ? `AND refund_status = '${refundWas}'` : '';
    const tx = await this.db.connect();
    try {
      await tx.query('BEGIN');
      const { rows } = await tx.query<Order>(
        `UPDATE checkout.orders SET status = $2, version = version + 1, updated_at = now()${assignments}
         WHERE id = $1 AND status = ANY($3) ${guard} RETURNING *`,
        [orderId, to, from, ...columns.map((c) => (set as Record<string, unknown>)[c])],
      );
      const o = rows[0];
      if (o) {
        const eventId = randomUUID();
        const envelope = {
          event_id: eventId,
          type,
          schema_version: 1,
          aggregate_id: o.id,
          aggregate_version: o.version,
          occurred_at: new Date().toISOString(),
          correlation_id: o.correlation_id,
          payload: {
            order_id: o.id,
            reservation_id: o.reservation_id,
            user_id: o.user_id,
            store_id: o.store_id,
            product_id: o.product_id,
            qty: o.qty,
            amount_paise: Number(o.amount_paise),
            ...(type === 'order.cancelled' ? { reason: o.cancel_reason } : {}),
          },
        };
        await tx.query('INSERT INTO checkout.outbox (event_id, topic, key, envelope) VALUES ($1, $2, $3, $4)', [
          eventId,
          TOPICS.orders,
          `${o.store_id}:${o.product_id}`,
          envelope,
        ]);
      }
      await tx.query('COMMIT');
      if (o) {
        runWithCorrelation(o.correlation_id, () =>
          log.info(
            { order_id: o.id, reservation_id: o.reservation_id, status: o.status, event: type, reason: o.cancel_reason ?? undefined },
            'order changed',
          ),
        );
      }
      return o;
    } catch (err) {
      await tx.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      tx.release();
    }
  }
}
