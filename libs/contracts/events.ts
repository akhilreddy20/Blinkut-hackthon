import { z } from 'zod';
import { Id } from './http';

const count = z.number().int().nonnegative();
const qty = z.number().int().positive();

const reservation = z.object({ reservation_id: z.uuid(), qty });
const order = z.object({
  order_id: z.uuid(),
  reservation_id: z.uuid(),
  user_id: z.uuid(),
  store_id: Id,
  product_id: Id,
  qty,
  amount_paise: count,
});

export const TOPICS = {
  stock: 'blinkut.stock',
  reservations: 'blinkut.reservations',
  orders: 'blinkut.orders',
} as const;

/** Stock events carry the absolute `available`, so replaying them is safe. */
export const EVENT_PAYLOADS = {
  'stock.reset': z.object({ available: count, seeded: count, epoch: qty }),
  'stock.reserved': reservation.extend({ available: count }),
  'stock.released': reservation.extend({ available: count, reason: z.enum(['expired', 'payment_failed']) }),
  'reservation.confirmed': reservation.extend({ order_id: z.uuid(), store_id: Id, product_id: Id }),
  'order.created': order,
  'order.confirmed': order,
  'order.cancelled': order.extend({ reason: z.string() }),
  'order.refunded': order,
} as const;

export type EventType = keyof typeof EVENT_PAYLOADS;

export const envelopeSchema = <T extends EventType>(type: T) =>
  z.object({
    event_id: z.uuid(),
    type: z.literal(type),
    schema_version: z.literal(1),
    aggregate_id: z.string().min(1),
    aggregate_version: qty,
    occurred_at: z.iso.datetime({ offset: true }),
    correlation_id: z.string().min(1),
    payload: EVENT_PAYLOADS[type],
  });

export type Envelope<T extends EventType> = z.infer<ReturnType<typeof envelopeSchema<T>>>;
