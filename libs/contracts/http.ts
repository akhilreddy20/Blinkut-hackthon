import { z } from 'zod';

/** No ':' allowed, because event keys are "storeId:productId". */
export const Id = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/);

export const ReserveRequest = z.object({ store_id: Id, product_id: Id, qty: z.number().int().min(1).max(10) });
export const CheckoutRequest = z.object({ reservation_id: z.uuid() });
export const EvalSetupRequest = z.object({
  store_id: Id,
  product_id: Id,
  stock: z.number().int().min(0).max(1_000_000),
  users: z.number().int().min(1).max(20_000),
});

export const IdempotencyKey = z.string().min(1).max(200);

export type ReserveRequest = z.infer<typeof ReserveRequest>;
export type CheckoutRequest = z.infer<typeof CheckoutRequest>;
export type EvalSetupRequest = z.infer<typeof EvalSetupRequest>;
