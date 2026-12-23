import { z } from 'zod';

export const SIGNATURE_HEADER = 'x-signature';

export const PaymentWebhook = z.object({
  event_id: z.string().min(1).max(100),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  payment_id: z.string().min(1).max(100),
  order_id: z.uuid(),
  amount_paise: z.number().int().nonnegative(),
  currency: z.literal('INR'),
  occurred_at: z.iso.datetime({ offset: true }),
});

export type PaymentWebhook = z.infer<typeof PaymentWebhook>;
