// Needs the real broker: npm run infra:up.
import { prepareDatabase } from './setup';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { ReadModel } from '../apps/catalog/read-model';
import { pending, replay } from '../apps/dlq/dead-letters';
import { rebuild } from '../apps/catalog/rebuild';
import { Gate } from '../apps/inventory/gate';
import { InventoryService, Item } from '../apps/inventory/inventory.service';
import { Bus, createBus } from '../libs/common/bus';
import { createPool } from '../libs/common/db';
import { each, Poison } from '../libs/common/dead-letter';
import { OutboxRelay } from '../libs/common/outbox-relay';
import { createRedis } from '../libs/common/redis';
import { DeadLetter, TOPICS } from '../libs/contracts';

let stockDb: Pool;
let catalogDb: Pool;
let redis: Redis;
let inventory: InventoryService;
let bus: Bus;
let model: ReadModel;
let stopConsumer: () => Promise<void>;
const received: { key: string; version: number; event_id: string }[] = [];

before(async () => {
  await prepareDatabase();
  // New topics each run: deleting and recreating the same names races the broker.
  process.env.TOPIC_PREFIX = `test-${Date.now()}.`;
  stockDb = createPool('svc_inventory');
  catalogDb = createPool('svc_catalog');
  redis = createRedis();
  inventory = new InventoryService(stockDb, new Gate(redis));
  model = new ReadModel(catalogDb);
  // Fresh topics and an empty outbox, so this run sees only its own events.
  await stockDb.query('DELETE FROM inventory.outbox');
  bus = createBus();
  await bus.ensureTopics();
  stopConsumer = await bus.consume(`catalog-${randomUUID()}`, [TOPICS.stock], async (records) => {
    for (const { value, key } of records) {
      const e = JSON.parse(value);
      received.push({ key, version: e.aggregate_version, event_id: e.event_id });
    }
    return model.applyMany(records);
  });
}, { timeout: 60_000 });

after(async () => {
  await stopConsumer?.();
  await bus?.deleteTopics();
  await bus?.close();
  redis?.disconnect();
  await Promise.all([stockDb?.end(), catalogDb?.end()]);
}, { timeout: 60_000 });

async function until(condition: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 600; i++) {
    if (await condition()) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A product with some traffic: holds, one expiry and one more hold. */
async function busyProduct(): Promise<Item> {
  const item = { storeId: `e-${randomUUID()}`, productId: 'p1' };
  await inventory.reset(item, 20);
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await inventory.reserve(randomUUID(), item, 2))!);
  await stockDb.query("UPDATE inventory.reservations SET expires_at = now() - interval '1 second' WHERE id = $1", [ids[0]]);
  await inventory.sweepExpired();
  await inventory.reserve(randomUUID(), item, 1);
  return item;
}

const truth = async ({ storeId }: Item) =>
  (await stockDb.query('SELECT available, version::int FROM inventory.stock WHERE store_id = $1', [storeId])).rows[0];
const shown = async ({ storeId }: Item) =>
  (await catalogDb.query('SELECT available, version::int FROM catalog.products WHERE store_id = $1', [storeId])).rows[0];
const keyOf = (item: Item) => `${item.storeId}:${item.productId}`;
const caughtUp = async (item: Item) => (await shown(item))?.version === (await truth(item)).version;

test('events arrive in version order per key and the read model matches', { timeout: 60_000 }, async () => {
  const items = [await busyProduct(), await busyProduct(), await busyProduct()];
  const relay = new OutboxRelay(stockDb, bus, 'inventory');
  await relay.drain();
  for (const item of items) {
    await until(() => caughtUp(item), 'the read model');
    assert.deepEqual(await shown(item), await truth(item));
    const versions = received.filter((r) => r.key === keyOf(item)).map((r) => r.version);
    assert.deepEqual(versions, Array.from({ length: versions.length }, (_, i) => i + 1));
  }
});

test('a relay that dies after publishing repeats the events and nothing is lost or doubled', { timeout: 60_000 }, async () => {
  const item = await busyProduct();
  const pending = async () =>
    (await stockDb.query('SELECT count(*)::int AS n FROM inventory.outbox WHERE published_at IS NULL')).rows[0].n as number;
  const total = await pending();

  const dying = new OutboxRelay(stockDb, bus, 'inventory', () => {
    throw new Error('crash before marking the rows sent');
  });
  await assert.rejects(dying.runOnce(), /crash before marking/);
  assert.equal(await pending(), total, 'nothing was marked');

  await new OutboxRelay(stockDb, bus, 'inventory').drain();
  assert.equal(await pending(), 0);
  const mine = () => received.filter((r) => r.key === keyOf(item));
  await until(() => mine().length >= total * 2, 'the repeated events');
  assert.equal(new Set(mine().map((r) => r.event_id)).size, total, 'every event arrived, each twice');
  assert.deepEqual(await shown(item), await truth(item));
});

test('rebuilding the read model from the topic matches live state', { timeout: 150_000 }, async () => {
  const items = [await busyProduct(), await busyProduct()];
  await new OutboxRelay(stockDb, bus, 'inventory').drain();
  // Let the live consumer finish first, so only the rebuild can put the rows back.
  for (const item of items) await until(() => caughtUp(item), 'the live consumer');
  await catalogDb.query('DELETE FROM catalog.products');
  assert.ok((await rebuild()) > 0);
  for (const item of items) assert.deepEqual(await shown(item), await truth(item));
});

test('a message the consumer refuses is set aside, and replayed once it can be handled', async () => {
  const good = `dl-${randomUUID()}`;
  const refused = `{"poison":"${good}"}`;
  const handled: string[] = [];
  const stop = await bus.consume('notification', [TOPICS.orders], (records) =>
    each(records, async (value) => {
      if (value === refused) throw new Poison('not understood yet');
      handled.push(value);
    }),
  );
  try {
    await bus.publish([
      { topic: TOPICS.orders, key: good, value: refused },
      { topic: TOPICS.orders, key: good, value: good },
    ]);
    let waiting: DeadLetter[] = [];
    await until(async () => (waiting = await pending(bus)).some((l) => l.value === refused) && handled.includes(good), 'the letter');
    assert.equal(waiting.find((l) => l.value === refused)!.error, 'not understood yet');
  } finally {
    await stop();
  }
  const fail = async () => {
    throw new Error('still broken');
  };
  assert.deepEqual(await replay(bus, { 'catalog-readmodel': fail, notification: fail }), { applied: 0, failed: 1 });
  assert.equal((await pending(bus))[0].attempts, 2);
  const seen: string[] = [];
  const accept = async (value: string) => void seen.push(value);
  assert.deepEqual(await replay(bus, { 'catalog-readmodel': accept, notification: accept }), { applied: 1, failed: 0 });
  assert.deepEqual(seen, [refused]);
  assert.deepEqual(await pending(bus), []);
});
