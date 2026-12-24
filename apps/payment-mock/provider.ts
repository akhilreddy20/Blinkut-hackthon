import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { env, envInt } from '../../libs/common/config';
import { CORRELATION_HEADER } from '../../libs/common/context';
import { log } from '../../libs/common/logger';
import { send } from '../../libs/common/outbound';
import { signWebhook } from '../../libs/common/signature';
import { PaymentWebhook, SIGNATURE_HEADER } from '../../libs/contracts';

const rate = (name: string, fallback: number) => Number(env(name, String(fallback)));

/**
 * A stand-in for a payment gateway: idempotent charges and refunds, and signed webhooks
 * that arrive late, sometimes twice, and sometimes report failure.
 */
export class Provider {
  constructor(private readonly db: Pool) {}

  /** The same key returns the same payment; the same key for something else is refused. */
  async charge(key: string, orderId: string, amountPaise: number, correlationId: string) {
    const min = envInt('PAYMENT_DELAY_MIN_MS', 200);
    const delay = min + Math.random() * Math.max(0, envInt('PAYMENT_DELAY_MAX_MS', 1500) - min);
    const outcome = Math.random() < rate('PAYMENT_FAILURE_RATE', 0.02) ? 'failed' : 'succeeded';
    await this.db.query(
      `INSERT INTO payments.payments (id, idempotency_key, order_id, amount_paise, status, outcome, settle_at, correlation_id)
       VALUES ($1, $2, $3, $4, 'pending', $5, now() + make_interval(secs => $6), $7)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [`pay_${randomUUID()}`, key, orderId, amountPaise, outcome, delay / 1000, correlationId],
    );
    const { rows } = await this.db.query(
      'SELECT id, status, order_id, amount_paise::int FROM payments.payments WHERE idempotency_key = $1',
      [key],
    );
    const p = rows[0];
    if (p.order_id !== orderId || p.amount_paise !== amountPaise) return undefined;
    return { id: p.id as string, status: p.status as string, amount_paise: p.amount_paise as number };
  }

  async find(orderId: string) {
    const { rows } = await this.db.query(
      'SELECT id, status, amount_paise::int, refund_key IS NOT NULL AS refunded FROM payments.payments WHERE order_id = $1',
      [orderId],
    );
    return rows;
  }

  /** Refunds a successful payment once. Repeating the same key succeeds. */
  async refund(key: string, paymentId: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE payments.payments SET refund_key = $1
       WHERE id = $2 AND status = 'succeeded' AND (refund_key IS NULL OR refund_key = $1)`,
      [key, paymentId],
    );
    return rowCount === 1;
  }

  /** Decides due payments and queues their webhooks, in one transaction. */
  async settleDue(batch = 100): Promise<number> {
    const tx = await this.db.connect();
    try {
      await tx.query('BEGIN');
      const { rows } = await tx.query(
        `UPDATE payments.payments SET status = outcome
         WHERE id IN (SELECT id FROM payments.payments WHERE status = 'pending' AND settle_at <= now()
                      ORDER BY settle_at LIMIT $1 FOR UPDATE SKIP LOCKED)
         RETURNING id, order_id, amount_paise::int, status, correlation_id`,
        [batch],
      );
      for (const p of rows) {
        const event: PaymentWebhook = {
          event_id: `evt_${randomUUID()}`,
          type: p.status === 'succeeded' ? 'payment.succeeded' : 'payment.failed',
          payment_id: p.id,
          order_id: p.order_id,
          amount_paise: p.amount_paise,
          currency: 'INR',
          occurred_at: new Date().toISOString(),
        };
        const copies = Math.random() < rate('PAYMENT_DUPLICATE_RATE', 0.1) ? 2 : 1;
        await tx.query(
          `INSERT INTO payments.deliveries (payment_id, body, correlation_id)
           SELECT $1, $2, $3 FROM generate_series(1, $4)`,
          [p.id, JSON.stringify(event), p.correlation_id, copies],
        );
      }
      await tx.query('COMMIT');
      return rows.length;
    } catch (err) {
      await tx.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      tx.release();
    }
  }

  /** Sends queued webhooks, retrying with backoff until one is accepted. Signed at send time. */
  async deliverDue(batch = 50): Promise<number> {
    const { rows } = await this.db.query(
      `UPDATE payments.deliveries SET attempts = attempts + 1,
         due_at = now() + make_interval(secs => LEAST(60, power(2, attempts)))
       WHERE id IN (SELECT id FROM payments.deliveries WHERE delivered_at IS NULL AND due_at <= now() AND attempts < 12
                    ORDER BY due_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING id, body, correlation_id`,
      [batch],
    );
    await Promise.all(
      rows.map(async (d) => {
        const body = Buffer.from(d.body);
        try {
          const res = await send(env('WEBHOOK_URL', 'http://127.0.0.1:3000/api/payments/webhook'), {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              [SIGNATURE_HEADER]: signWebhook(env('WEBHOOK_SECRET'), body),
              [CORRELATION_HEADER]: d.correlation_id,
            },
            body,
            timeoutMs: 3000,
          });
          if (res.status < 200 || res.status > 299) return;
          await this.db.query('UPDATE payments.deliveries SET delivered_at = now() WHERE id = $1', [d.id]);
        } catch (err) {
          log.warn({ err: (err as Error).message }, 'webhook delivery failed, will retry');
        }
      }),
    );
    return rows.length;
  }
}
