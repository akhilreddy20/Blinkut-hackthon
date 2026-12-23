import { prepareDatabase } from './setup';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { createCatalog } from '../apps/catalog/app';
import { createGateway } from '../apps/gateway/app';
import { createInventory } from '../apps/inventory/app';
import { Gate } from '../apps/inventory/gate';
import { gateKey } from '../libs/common/keys';
import { InventoryService, Item } from '../apps/inventory/inventory.service';
import { createPool } from '../libs/common/db';
import { createRedis } from '../libs/common/redis';
import { envelopeSchema, EventType } from '../libs/contracts';

let db: Pool;
let redis: Redis;
let inventory: InventoryService;
const apps: NestExpressApplication[] = [];
let base: string;

before(async () => {
  await prepareDatabase();
  process.env.AUTH_SECRET ??= 'test-secret';
  process.env.EVAL_ENABLED = 'true';
  db = createPool('svc_inventory');
  // The sweeper is global, so holds left by an earlier run would be counted in this one.
  await db.query('DELETE FROM inventory.reservations');
  await db.query('DELETE FROM inventory.outbox');
  await db.query('DELETE FROM inventory.stock');
  redis = createRedis();
  await redis.ping();
  inventory = new InventoryService(db, new Gate(redis));
  const catalog = await createCatalog();
  await catalog.listen(0, '127.0.0.1');
  process.env.CATALOG_URL = `http://127.0.0.1:${(catalog.getHttpServer().address() as AddressInfo).port}`;
  const service = await createInventory();
  await service.listen(0, '127.0.0.1');
  process.env.INVENTORY_URL = `http://127.0.0.1:${(service.getHttpServer().address() as AddressInfo).port}`;
  const gateway = await createGateway();
  await gateway.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(gateway.getHttpServer().address() as AddressInfo).port}`;
  apps.push(gateway, service, catalog);
});
after(async () => {
  for (const app of apps) await app.close();
  redis.disconnect();
  await db.end();
});

/**
 * Windows refuses new connections when hundreds arrive at once. A refused request never
 * reached the server, so sending it again cannot reserve twice. Nothing else is retried.
 */
async function send(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      if ((err as { cause?: { code?: string } }).cause?.code !== 'ECONNREFUSED' || attempt === 100) throw err;
      await new Promise((done) => setTimeout(done, 10 + Math.random() * 40));
    }
  }
}

async function seed(stock: number): Promise<Item> {
  const item = { storeId: `t-${randomUUID()}`, productId: 'p1' };
  await inventory.reset(item, stock);
  return item;
}

/** The oversell invariant: what is on the shelf plus what is promised equals what was seeded. */
async function state({ storeId, productId }: Item) {
  const { rows } = await db.query(
    `SELECT k.seeded, k.available, k.version::int,
       COALESCE(SUM(r.qty) FILTER (WHERE r.status IN ('HELD','PAYING','CONFIRMED') AND r.epoch = k.epoch), 0)::int AS active
     FROM inventory.stock k LEFT JOIN inventory.reservations r USING (store_id, product_id)
     WHERE k.store_id = $1 AND k.product_id = $2 GROUP BY k.store_id, k.product_id`,
    [storeId, productId],
  );
  const s = rows[0] as { seeded: number; available: number; version: number; active: number };
  assert.equal(s.available + s.active, s.seeded, 'invariant broken');
  return s;
}

const expire = (id: string) => db.query("UPDATE inventory.reservations SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
const statusOf = async (id: string) =>
  (await db.query('SELECT status FROM inventory.reservations WHERE id = $1', [id])).rows[0].status as string;
const events = async ({ storeId, productId }: Item) =>
  (await db.query('SELECT envelope FROM inventory.outbox WHERE key = $1 ORDER BY id', [`${storeId}:${productId}`])).rows.map(
    (r) => r.envelope as { type: EventType; aggregate_version: number; payload: { available?: number } },
  );
async function hold(item: Item, qty = 1, user = randomUUID()) {
  const id = await inventory.reserve(user, item, qty);
  assert.ok(id, 'expected stock');
  return { id, user, order: randomUUID() };
}

test('500 concurrent reserves against stock 100 through the gateway: exactly 100 succeed', async (t) => {
  const store = `t-${randomUUID()}`;
  const setup = await fetch(`${base}/api/eval/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ store_id: store, product_id: 'p1', stock: 100, users: 500 }),
  });
  assert.equal(setup.status, 200);
  const { users } = (await setup.json()) as { users: { token: string }[] };

  const started = Date.now();
  const results = await Promise.all(
    users.map(async ({ token }) => {
      const res = await send(`${base}/api/cart/reserve`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ store_id: store, product_id: 'p1', qty: 1 }),
      });
      return { status: res.status, body: (await res.json()) as { reservation_id?: string } };
    }),
  );
  t.diagnostic(`500 requests answered in ${Date.now() - started} ms`);

  const count = (status: number) => results.filter((r) => r.status === status).length;
  assert.deepEqual({ ok: count(200), soldOut: count(409), other: 500 - count(200) - count(409) }, { ok: 100, soldOut: 400, other: 0 });
  assert.equal(new Set(results.flatMap((r) => r.body.reservation_id ?? [])).size, 100);
  const s = await state({ storeId: store, productId: 'p1' });
  assert.deepEqual([s.available, s.active], [0, 100]);
});

test('mixed quantities never oversell, and events carry one version each', async () => {
  const item = await seed(50);
  const got = await Promise.all(
    Array.from({ length: 200 }, (_, i) => inventory.reserve(randomUUID(), item, (i % 3) + 1).then((id) => (id ? (i % 3) + 1 : 0))),
  );
  const s = await state(item);
  assert.equal(got.reduce((a, b) => a + b, 0), 50 - s.available);
  assert.ok(s.available >= 0);

  const all = await events(item);
  assert.deepEqual(all.map((e) => e.aggregate_version), all.map((_, i) => i + 1), 'versions must be gapless and in outbox order');
  assert.equal(all.at(-1)!.payload.available, s.available);
  for (const e of all) envelopeSchema(e.type).parse(e);
});

test('the gate rejects when sold out and reopens when stock is released', async () => {
  const item = await seed(1);
  const a = await hold(item);
  assert.equal(await redis.hget(gateKey(item.storeId, item.productId), 'sold_out'), '1');
  assert.equal(await inventory.reserve(randomUUID(), item, 1), null);
  await expire(a.id);
  assert.equal(await inventory.sweepExpired(), 1);
  assert.equal(await redis.hget(gateKey(item.storeId, item.productId), 'sold_out'), '0');
  assert.ok(await inventory.reserve(randomUUID(), item, 1));
  await state(item);
});

test('an older write cannot close a reopened gate', async () => {
  const gate = new Gate(redis);
  const store = `t-${randomUUID()}`;
  await gate.record(store, 'p', 10, 5);
  await gate.record(store, 'p', 9, 0);
  assert.equal(await gate.isSoldOut(store, 'p'), false);
});

test('a lost or stale gate cannot grant stock', async () => {
  const item = await seed(1);
  await hold(item);
  await redis.del(gateKey(item.storeId, item.productId));
  assert.equal(await inventory.reserve(randomUUID(), item, 1), null);
  assert.equal((await state(item)).available, 0);
});

test('expiry racing checkout: exactly one side wins, 60 times', async (t) => {
  const item = await seed(60);
  let paid = 0;
  for (let i = 0; i < 60; i++) {
    const h = await hold(item);
    // Arrive anywhere from 40 ms before the deadline to 40 ms after. Windows timers tick in ~15 ms steps.
    await db.query("UPDATE inventory.reservations SET expires_at = now() + interval '40 milliseconds' WHERE id = $1", [h.id]);
    await new Promise((done) => setTimeout(done, (i % 9) * 10));
    const [result] = await Promise.all([inventory.markPaying(h.id, h.user, h.order), inventory.sweepExpired()]);
    await inventory.sweepExpired();
    const status = await statusOf(h.id);
    if (result.result === 'paying') {
      assert.equal(status, 'PAYING', 'a reservation that moved to PAYING got a new deadline');
      paid += 1;
    } else {
      assert.equal(result.result, 'released');
      assert.equal(status, 'RELEASED');
    }
    await state(item);
  }
  assert.ok(paid > 0 && paid < 60, 'both outcomes must occur for this to test anything');
  t.diagnostic(`checkout won ${paid} times, expiry won ${60 - paid}`);
});

test('concurrent sweepers release each reservation once', async () => {
  const item = await seed(80);
  const held = await Promise.all(Array.from({ length: 80 }, () => hold(item)));
  await db.query("UPDATE inventory.reservations SET expires_at = now() - interval '1 second' WHERE store_id = $1", [item.storeId]);
  const counts = await Promise.all(Array.from({ length: 6 }, () => inventory.sweepExpired()));
  assert.equal(counts.reduce((a, b) => a + b, 0), held.length);
  assert.equal((await state(item)).available, 80);
  assert.equal((await events(item)).filter((e) => e.type === 'stock.released').length, 80);
});

test('checkout and payment moves are guarded and repeatable', async () => {
  const item = await seed(2);
  const a = await hold(item);
  assert.equal((await inventory.markPaying(a.id, randomUUID(), a.order)).result, 'not_found', 'another user');
  assert.equal((await inventory.confirm(a.id, a.order)).result, 'not_found', 'not yet paying');
  assert.equal((await inventory.markPaying(a.id, a.user, a.order)).result, 'paying');
  assert.equal((await inventory.markPaying(a.id, a.user, a.order)).result, 'paying');
  assert.equal((await inventory.markPaying(a.id, a.user, randomUUID())).result, 'conflict');

  const results = await Promise.all(Array.from({ length: 10 }, () => inventory.confirm(a.id, a.order)));
  assert.ok(results.every((r) => r.result === 'confirmed' && r.reservationId === a.id));
  assert.equal(await inventory.releaseForOrder(a.id, a.order), false, 'confirmed cannot be released');
  assert.equal((await events(item)).filter((e) => e.type === 'reservation.confirmed').length, 1);

  const b = await hold(item);
  await inventory.markPaying(b.id, b.user, b.order);
  const released = await Promise.all(Array.from({ length: 10 }, () => inventory.releaseForOrder(b.id, b.order)));
  assert.equal(released.filter(Boolean).length, 1);
  assert.equal((await state(item)).available, 1);
});

test('late payment takes the stock again exactly once', async () => {
  const item = await seed(3);
  const a = await hold(item);
  await inventory.markPaying(a.id, a.user, a.order);
  await expire(a.id);
  await inventory.sweepExpired();

  const results = await Promise.all(Array.from({ length: 10 }, () => inventory.confirm(a.id, a.order)));
  const ids = new Set(results.map((r) => (r.result === 'confirmed' ? r.reservationId : r.result)));
  assert.equal(ids.size, 1);
  assert.notEqual([...ids][0], a.id);
  assert.deepEqual([(await state(item)).available, (await state(item)).active], [2, 1]);
  for (const e of await events(item)) envelopeSchema(e.type).parse(e);
});

test('late payment after the stock is gone reports sold_out, so it can be refunded', async () => {
  const item = await seed(1);
  const a = await hold(item);
  await inventory.markPaying(a.id, a.user, a.order);
  await expire(a.id);
  await inventory.sweepExpired();
  await hold(item);
  assert.equal((await inventory.confirm(a.id, a.order)).result, 'sold_out');
  await state(item);
});

test('a reset cuts off the previous run', async () => {
  const item = await seed(5);
  const held = await hold(item, 2);
  const paying = await hold(item, 1);
  await inventory.markPaying(paying.id, paying.user, paying.order);
  const before = await state(item);

  await inventory.reset(item, 7);
  const s = await state(item);
  assert.deepEqual([s.available, s.active, s.version > before.version], [7, 0, true]);
  assert.equal((await inventory.markPaying(held.id, held.user, held.order)).result, 'released');
  assert.equal((await inventory.confirm(paying.id, paying.order)).result, 'sold_out');
  assert.equal(await inventory.releaseForOrder(paying.id, paying.order), false);
  assert.equal((await state(item)).available, 7);
});

test('with Redis unreachable, reserves still work and still cannot oversell', async () => {
  const item = await seed(1);
  const { default: RedisClient } = await import('ioredis');
  const dead = new RedisClient('redis://127.0.0.1:1', { maxRetriesPerRequest: 1, commandTimeout: 200 });
  dead.on('error', () => {});
  const blind = new InventoryService(db, new Gate(dead));
  try {
    assert.ok(await blind.reserve(randomUUID(), item, 1));
    assert.equal(await blind.reserve(randomUUID(), item, 1), null);
    assert.equal((await state(item)).available, 0);
  } finally {
    dead.disconnect();
  }
});

test('a hot row that stays locked sheds with 429 instead of failing', async () => {
  const item = await seed(5);
  const blocker = await db.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM inventory.stock WHERE store_id = $1 FOR UPDATE', [item.storeId]);
    const res = await fetch(`${process.env.INVENTORY_URL}/internal/reservations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user-id': randomUUID() },
      body: JSON.stringify({ store_id: item.storeId, product_id: item.productId, qty: 1 }),
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '1');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  assert.equal((await state(item)).available, 5);
});
