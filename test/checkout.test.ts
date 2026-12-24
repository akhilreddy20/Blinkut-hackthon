import { prepareDatabase } from './setup';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Pool } from 'pg';
import { createCheckout } from '../apps/checkout/app';
import { CheckoutService } from '../apps/checkout/checkout.service';
import { InventoryClient } from '../apps/checkout/clients';
import { createGateway } from '../apps/gateway/app';
import { createInventory } from '../apps/inventory/app';
import { InventoryService, Item } from '../apps/inventory/inventory.service';
import { createPaymentMock } from '../apps/payment-mock/app';
import { Provider } from '../apps/payment-mock/provider';
import { signUserToken } from '../libs/common/auth';
import { createPool } from '../libs/common/db';
import { signWebhook } from '../libs/common/signature';
import { envelopeSchema, EventType, PaymentWebhook } from '../libs/contracts';

let gateway: NestExpressApplication;
let base: string;
let checkout: CheckoutService;
let inventory: InventoryService;
let provider: Provider;
let stockDb: Pool;
let orderDb: Pool;
let payDb: Pool;
const apps: NestExpressApplication[] = [];

async function start(app: NestExpressApplication) {
  await app.listen(0, '127.0.0.1');
  apps.push(app);
  return `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
}

before(async () => {
  await prepareDatabase();
  process.env.AUTH_SECRET ??= 'test-secret';
  process.env.EVAL_ENABLED = 'true';
  stockDb = createPool('svc_inventory');
  orderDb = createPool('svc_checkout');
  payDb = createPool('svc_payments');
  // Leftovers from earlier runs would be picked up by the workers under test.
  await orderDb.query('DELETE FROM checkout.orders');
  await orderDb.query('DELETE FROM checkout.webhook_inbox');
  await orderDb.query('DELETE FROM checkout.outbox');
  await payDb.query('DELETE FROM payments.payments');

  const inventoryApp = await createInventory();
  process.env.INVENTORY_URL = await start(inventoryApp);
  const paymentApp = await createPaymentMock();
  process.env.PAYMENTS_URL = await start(paymentApp);
  const checkoutApp = await createCheckout();
  process.env.CHECKOUT_URL = await start(checkoutApp);
  gateway = await createGateway();
  base = await start(gateway);
  process.env.WEBHOOK_URL = `${base}/api/payments/webhook`;

  checkout = checkoutApp.get(CheckoutService);
  inventory = inventoryApp.get(InventoryService);
  provider = paymentApp.get(Provider);
});
beforeEach(() => {
  Object.assign(process.env, {
    PAYMENT_DELAY_MIN_MS: '0',
    PAYMENT_DELAY_MAX_MS: '0',
    PAYMENT_FAILURE_RATE: '0',
    PAYMENT_DUPLICATE_RATE: '0',
  });
});
after(async () => {
  for (const app of apps.reverse()) await app.close();
  await Promise.all([stockDb, orderDb, payDb].map((p) => p.end()));
});

// ---- helpers ---------------------------------------------------------------------------------

async function buyer(stock = 5) {
  const item = { storeId: `c-${randomUUID()}`, productId: 'p1' };
  await inventory.reset(item, stock);
  const user = randomUUID();
  const reservation = (await inventory.reserve(user, item, 1))!;
  return { item, user, reservation };
}

async function api(user: string, reservation: string, key: string = randomUUID()) {
  const res = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { authorization: `Bearer ${signUserToken(user)}`, 'idempotency-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ reservation_id: reservation }),
  });
  return { status: res.status, body: (await res.json()) as { id: string; status: string; refund_status?: string } };
}

const orderOf = async (id: string) => (await checkout.find(id))!;
const paymentsFor = (orderId: string) => provider.find(orderId);
const available = async ({ storeId, productId }: Item) =>
  (await stockDb.query('SELECT available FROM inventory.stock WHERE store_id = $1 AND product_id = $2', [storeId, productId]))
    .rows[0].available as number;
const expireHold = async (reservation: string) => {
  await stockDb.query("UPDATE inventory.reservations SET expires_at = now() - interval '1 second' WHERE id = $1", [reservation]);
  await inventory.sweepExpired();
};

async function event(orderId: string, type: PaymentWebhook['type'], overrides: Partial<PaymentWebhook> = {}) {
  const order = await orderOf(orderId);
  return {
    event_id: `evt_${randomUUID()}`,
    type,
    payment_id: order.payment_id!,
    order_id: orderId,
    amount_paise: Number(order.amount_paise),
    currency: 'INR' as const,
    occurred_at: new Date().toISOString(),
    ...overrides,
  };
}

function deliver(body: object | string, signature?: string) {
  const raw = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return fetch(`${base}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature': signature ?? signWebhook(process.env.WEBHOOK_SECRET!, raw),
    },
    body: raw,
  });
}

/** Lets the inbox finish, including the processing the webhook route starts on its own. */
async function drain() {
  for (let i = 0; i < 200; i++) {
    await checkout.processInbox();
    const { rows } = await orderDb.query('SELECT count(*)::int AS n FROM checkout.webhook_inbox WHERE processed_at IS NULL');
    if (rows[0].n === 0) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  assert.fail('inbox did not drain');
}

// ---- tests -----------------------------------------------------------------------------------

test('reserve, checkout, webhook: the order ends CONFIRMED with one charge', async () => {
  const b = await buyer();
  const res = await api(b.user, b.reservation);
  assert.equal(res.status, 201);
  assert.equal(res.body.status, 'PAYING');

  await provider.settleDue();
  await provider.deliverDue();
  await drain();

  const got = await fetch(`${base}/api/orders/${res.body.id}`, { headers: { authorization: `Bearer ${signUserToken(b.user)}` } });
  assert.equal(((await got.json()) as { status: string }).status, 'CONFIRMED');
  assert.equal((await paymentsFor(res.body.id)).length, 1);
  assert.equal(await available(b.item), 4);

  const other = await fetch(`${base}/api/orders/${res.body.id}`, { headers: { authorization: `Bearer ${signUserToken(randomUUID())}` } });
  assert.equal(other.status, 404, "someone else's order is not visible");

  const { rows } = await orderDb.query("SELECT envelope FROM checkout.outbox WHERE envelope->>'aggregate_id' = $1 ORDER BY id", [res.body.id]);
  assert.deepEqual(rows.map((r) => r.envelope.type), ['order.created', 'order.confirmed']);
  for (const r of rows) envelopeSchema(r.envelope.type as EventType).parse(r.envelope);
});

test('20 concurrent checkouts with the same key: one order, one charge', async () => {
  const b = await buyer();
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 20 }, () => api(b.user, b.reservation, key)));
  assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.status)));
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  assert.equal((await paymentsFor(results[0].body.id)).length, 1);
});

test('20 concurrent checkouts with different keys: one order, the rest 409', async () => {
  const b = await buyer();
  const results = await Promise.all(Array.from({ length: 20 }, () => api(b.user, b.reservation)));
  const won = results.filter((r) => r.status === 201);
  assert.equal(won.length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, 19);
  assert.equal((await paymentsFor(won[0].body.id)).length, 1);
});

test('a reused key with a different body is 422', async () => {
  const b = await buyer();
  const key = randomUUID();
  await api(b.user, b.reservation, key);
  assert.equal((await api(b.user, randomUUID(), key)).status, 422);
});

test("another user's reservation is 404 and stays usable by its owner", async () => {
  const b = await buyer();
  assert.equal((await api(randomUUID(), b.reservation)).status, 404);
  assert.equal((await api(b.user, b.reservation)).body.status, 'PAYING');
});

test('checking out an expired reservation returns CANCELLED and charges nothing', async () => {
  const b = await buyer();
  await expireHold(b.reservation);
  const res = await api(b.user, b.reservation);
  assert.equal(res.body.status, 'CANCELLED');
  assert.equal((await paymentsFor(res.body.id)).length, 0);
});

test('a failed payment cancels the order and returns the stock', async () => {
  process.env.PAYMENT_FAILURE_RATE = '1';
  const b = await buyer();
  const { body } = await api(b.user, b.reservation);
  await provider.settleDue();
  await provider.deliverDue();
  await drain();
  assert.equal((await orderOf(body.id)).status, 'CANCELLED');
  assert.equal(await available(b.item), 5);
});

test('bad, stale and unsigned webhooks are 401 and nothing is stored', async () => {
  const b = await buyer();
  const { body } = await api(b.user, b.reservation);
  const e = await event(body.id, 'payment.succeeded');
  const raw = Buffer.from(JSON.stringify(e));
  const secret = process.env.WEBHOOK_SECRET!;
  const now = Math.floor(Date.now() / 1000);
  for (const signature of [
    signWebhook('wrong-secret', raw),
    signWebhook(secret, raw, now - 301),
    signWebhook(secret, raw, now + 302),
    signWebhook(secret, Buffer.from(raw.toString().replace('INR', 'INr'))),
    'nonsense',
    '',
  ]) {
    assert.equal((await deliver(e, signature)).status, 401, signature);
  }
  const { rows } = await orderDb.query('SELECT 1 FROM checkout.webhook_inbox WHERE event_id = $1', [e.event_id]);
  assert.equal(rows.length, 0);
  assert.equal((await orderOf(body.id)).status, 'PAYING');
});

test('duplicate webhooks, even concurrent ones, confirm once', async () => {
  const b = await buyer();
  const { body } = await api(b.user, b.reservation);
  const e = await event(body.id, 'payment.succeeded');
  const replies = await Promise.all(Array.from({ length: 10 }, () => deliver(e)));
  assert.ok(replies.every((r) => r.status === 200));
  // A second event id for the same payment must be harmless too.
  await deliver({ ...e, event_id: `evt_${randomUUID()}` });
  await drain();
  assert.equal((await orderOf(body.id)).status, 'CONFIRMED');
  assert.equal(await available(b.item), 4);
  const { rows } = await orderDb.query(
    "SELECT count(*)::int AS n FROM checkout.outbox WHERE envelope->>'aggregate_id' = $1 AND envelope->>'type' = 'order.confirmed'",
    [body.id],
  );
  assert.equal(rows[0].n, 1);
});

test('out of order: failed after succeeded is ignored', async () => {
  const b = await buyer();
  const { body } = await api(b.user, b.reservation);
  await deliver(await event(body.id, 'payment.succeeded'));
  await drain();
  await deliver(await event(body.id, 'payment.failed'));
  await drain();
  assert.equal((await orderOf(body.id)).status, 'CONFIRMED');
  assert.equal(await available(b.item), 4);
});

test('out of order: succeeded after failed still confirms by taking the stock again', async () => {
  const b = await buyer();
  const { body } = await api(b.user, b.reservation);
  await deliver(await event(body.id, 'payment.failed'));
  await drain();
  await deliver(await event(body.id, 'payment.succeeded'));
  await drain();
  assert.equal((await orderOf(body.id)).status, 'CONFIRMED');
  assert.equal(await available(b.item), 4);
});

test('a wrong amount or unknown order is stored, flagged and not applied', async () => {
  const b = await buyer();
  const { body } = await api(b.user, b.reservation);
  const wrong = await event(body.id, 'payment.succeeded', { amount_paise: 1 });
  const unknown = await event(body.id, 'payment.succeeded', { order_id: randomUUID() });
  assert.equal((await deliver(wrong)).status, 200);
  assert.equal((await deliver(unknown)).status, 200);
  await drain();
  const { rows } = await orderDb.query('SELECT event_id, last_error FROM checkout.webhook_inbox WHERE event_id = ANY($1)', [
    [wrong.event_id, unknown.event_id],
  ]);
  const errors = Object.fromEntries(rows.map((r) => [r.event_id, r.last_error]));
  assert.deepEqual([errors[wrong.event_id], errors[unknown.event_id]], ['amount_mismatch', 'unknown_order']);
  assert.equal((await orderOf(body.id)).status, 'PAYING');
});

test('late payment: stock still there, so the order is confirmed', async () => {
  const b = await buyer();
  const { body } = await api(b.user, b.reservation);
  await expireHold(b.reservation);
  assert.equal(await available(b.item), 5);
  await provider.settleDue();
  await provider.deliverDue();
  await drain();
  assert.equal((await orderOf(body.id)).status, 'CONFIRMED');
  assert.equal(await available(b.item), 4);
});

test('late payment after sell-out: cancelled, refunded once, never oversold', async () => {
  const b = await buyer(1);
  const { body } = await api(b.user, b.reservation);
  await expireHold(b.reservation);
  assert.ok(await inventory.reserve(randomUUID(), b.item, 1), 'someone else takes the last unit');
  const e = await event(body.id, 'payment.succeeded');
  await provider.settleDue();
  await deliver(e);
  await deliver({ ...e, event_id: `evt_${randomUUID()}` });
  await drain();
  const order = await orderOf(body.id);
  assert.deepEqual([order.status, order.refund_status], ['CANCELLED', 'DONE']);
  assert.equal((await paymentsFor(body.id))[0].refunded, true);
  assert.equal(await available(b.item), 0);
  const { rows } = await orderDb.query("SELECT envelope FROM checkout.outbox WHERE envelope->>'aggregate_id' = $1 ORDER BY id", [body.id]);
  assert.deepEqual(rows.map((r) => [r.envelope.type, r.envelope.aggregate_version]), [
    ['order.created', 2],
    ['order.cancelled', 3],
    ['order.refunded', 4],
  ]);
  for (const r of rows) envelopeSchema(r.envelope.type as EventType).parse(r.envelope);
});

test('a worker that lost its lease can neither move the order nor free it for others', async () => {
  const b = await buyer();
  const { body } = await api(b.user, b.reservation);
  const theirs = new Date(Date.now() + 30_000);
  // By the time Inventory answers this worker, its lease has run out and another worker holds the order.
  class SlowInventory extends InventoryClient {
    override async confirm(reservationId: string, orderId: string) {
      const result = await super.confirm(reservationId, orderId);
      await orderDb.query('UPDATE checkout.orders SET locked_until = $2 WHERE id = $1', [orderId, theirs]);
      return result;
    }
  }
  const slow = new CheckoutService(orderDb, new SlowInventory());
  const e = await event(body.id, 'payment.succeeded');
  const raw = Buffer.from(JSON.stringify(e));
  assert.equal(await slow.receive(e, raw), true);
  await slow.applyStored(e.event_id, raw);

  const order = await orderOf(body.id);
  assert.deepEqual([order.status, order.locked_until?.getTime()], ['PAYING', theirs.getTime()]);
  const inbox = async () =>
    (await orderDb.query('SELECT processed_at, last_error FROM checkout.webhook_inbox WHERE event_id = $1', [e.event_id])).rows[0];
  assert.deepEqual(await inbox(), { processed_at: null, last_error: 'lost the lease on the order' });

  // The other worker lets go; the event is tried again and takes effect once.
  await orderDb.query('UPDATE checkout.orders SET locked_until = NULL WHERE id = $1', [body.id]);
  await orderDb.query('UPDATE checkout.webhook_inbox SET next_attempt_at = now() WHERE event_id = $1', [e.event_id]);
  await drain();
  assert.equal((await orderOf(body.id)).status, 'CONFIRMED');
  assert.equal(await available(b.item), 4);
});

test('an event stored just before a crash is applied by a worker later', async () => {
  const b = await buyer();
  const { body } = await api(b.user, b.reservation);
  const e = await event(body.id, 'payment.succeeded');
  await checkout.receive(e, Buffer.from(JSON.stringify(e))); // the process dies here
  await checkout.processInbox();
  assert.equal((await orderOf(body.id)).status, 'PAYING', 'still claimed by the process that stored it');
  await orderDb.query('UPDATE checkout.webhook_inbox SET next_attempt_at = now() WHERE event_id = $1', [e.event_id]);
  await drain();
  assert.equal((await orderOf(body.id)).status, 'CONFIRMED');
});

test('a webhook for an order still PENDING waits and does not hold the reconciler back', async () => {
  const b = await buyer();
  const url = process.env.INVENTORY_URL!;
  process.env.INVENTORY_URL = 'http://127.0.0.1:1';
  const { body } = await api(b.user, b.reservation);
  process.env.INVENTORY_URL = url;
  assert.equal(body.status, 'PENDING');
  const touched = async () => (await orderDb.query('SELECT updated_at FROM checkout.orders WHERE id = $1', [body.id])).rows[0].updated_at.getTime();
  const before = await touched();
  const early = await event(body.id, 'payment.succeeded', { payment_id: 'pay_early', amount_paise: 9900 });
  assert.equal((await deliver(early)).status, 200);
  await new Promise((done) => setTimeout(done, 300));
  await checkout.processInbox();
  assert.equal(await touched(), before, 'retries must not make the order look recently worked on');
  await checkout.reconcile(0);
  await drain();
  assert.equal((await orderOf(body.id)).status, 'CONFIRMED');
});

test('a lost webhook is recovered by asking the provider', async () => {
  const b = await buyer();
  const { body } = await api(b.user, b.reservation);
  await provider.settleDue(); // the webhook is queued and never delivered
  await checkout.reconcile(0);
  assert.equal((await orderOf(body.id)).status, 'CONFIRMED');
});

test('provider down during checkout: the reconciler charges exactly once later', async () => {
  const b = await buyer();
  const url = process.env.PAYMENTS_URL!;
  process.env.PAYMENTS_URL = 'http://127.0.0.1:1';
  const res = await api(b.user, b.reservation);
  process.env.PAYMENTS_URL = url;
  assert.equal(res.body.status, 'PAYING');
  assert.equal((await paymentsFor(res.body.id)).length, 0);
  await Promise.all([checkout.reconcile(0), checkout.reconcile(0), checkout.reconcile(0)]);
  assert.equal((await paymentsFor(res.body.id)).length, 1);
});

test('Inventory down during checkout: the order waits as PENDING and then proceeds', async () => {
  const b = await buyer();
  const url = process.env.INVENTORY_URL!;
  process.env.INVENTORY_URL = 'http://127.0.0.1:1';
  const res = await api(b.user, b.reservation);
  process.env.INVENTORY_URL = url;
  assert.equal(res.body.status, 'PENDING');
  await checkout.reconcile(0);
  assert.equal((await orderOf(res.body.id)).status, 'PAYING');
  assert.equal((await paymentsFor(res.body.id)).length, 1);
});

test('the provider refuses a charge key reused for another amount', async () => {
  const order = randomUUID();
  const first = await provider.charge(`charge:${order}`, order, 100, 'c');
  assert.equal((await provider.charge(`charge:${order}`, order, 100, 'c'))!.id, first!.id);
  assert.equal(await provider.charge(`charge:${order}`, order, 200, 'c'), undefined);
});
