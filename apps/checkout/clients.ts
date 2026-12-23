import { env, envInt } from '../../libs/common/config';
import { CORRELATION_HEADER, correlationId } from '../../libs/common/context';

async function call(url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      [CORRELATION_HEADER]: correlationId() ?? '',
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(envInt('CALL_TIMEOUT_MS', 2000)),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, body };
}

/** An answer we cannot act on: leave the order where it is and try again later. */
export class Retryable extends Error {}

export interface Reserved {
  qty: number;
  store_id: string;
  product_id: string;
}
export type PayingReply =
  | ({ result: 'paying' } & Reserved)
  | ({ result: 'released' } & Reserved)
  | { result: 'not_found' }
  | { result: 'conflict' };

export class InventoryClient {
  private url = (id: string, action: string) =>
    `${env('INVENTORY_URL', 'http://127.0.0.1:3002')}/internal/reservations/${id}/${action}`;

  async markPaying(reservationId: string, userId: string, orderId: string): Promise<PayingReply> {
    const { status, body } = await call(this.url(reservationId, 'paying'), {
      method: 'POST',
      headers: { 'x-user-id': userId },
      body: { order_id: orderId },
    });
    if (status === 200) return { result: 'paying', ...(body as Reserved) };
    if (status === 410) return { result: 'released', ...(body as Reserved) };
    if (status === 404) return { result: 'not_found' };
    if (status === 409) return { result: 'conflict' };
    throw new Retryable(`inventory paying answered ${status}`);
  }

  async confirm(reservationId: string, orderId: string): Promise<'confirmed' | 'sold_out'> {
    const { status, body } = await call(this.url(reservationId, 'confirm'), { method: 'POST', body: { order_id: orderId } });
    if (status === 200) return 'confirmed';
    if (status === 409 && body.error === 'sold_out') return 'sold_out';
    throw new Retryable(`inventory confirm answered ${status}`);
  }

  async release(reservationId: string, orderId: string): Promise<void> {
    const { status } = await call(this.url(reservationId, 'release'), { method: 'POST', body: { order_id: orderId } });
    if (status !== 200) throw new Retryable(`inventory release answered ${status}`);
  }
}

export interface Payment {
  id: string;
  status: 'pending' | 'succeeded' | 'failed';
  amount_paise: number;
}

export class PaymentsClient {
  private url = (path: string) => env('PAYMENTS_URL', 'http://127.0.0.1:3004') + path;

  async charge(orderId: string, amountPaise: number): Promise<Payment> {
    const { status, body } = await call(this.url('/payments'), {
      method: 'POST',
      headers: { 'idempotency-key': `charge:${orderId}` },
      body: { order_id: orderId, amount_paise: amountPaise },
    });
    if (status !== 200) throw new Retryable(`charge answered ${status}`);
    return body as Payment;
  }

  async find(orderId: string): Promise<Payment | undefined> {
    const { status, body } = await call(this.url(`/payments?order_id=${orderId}`));
    if (status !== 200) throw new Retryable(`payment query answered ${status}`);
    return (body.payments as Payment[])[0];
  }

  async refund(orderId: string, paymentId: string): Promise<void> {
    const { status } = await call(this.url('/refunds'), {
      method: 'POST',
      headers: { 'idempotency-key': `refund:${orderId}` },
      body: { payment_id: paymentId },
    });
    if (status !== 200) throw new Retryable(`refund answered ${status}`);
  }
}
