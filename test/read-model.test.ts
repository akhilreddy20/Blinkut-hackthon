import { prepareDatabase } from './setup';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { Pool } from 'pg';
import { Cache } from '../apps/catalog/cache';
import { ReadModel } from '../apps/catalog/read-model';
import { Notifier } from '../apps/notification/notifier';
import { createPool } from '../libs/common/db';

let catalogDb: Pool;
let notificationDb: Pool;
before(async () => {
  await prepareDatabase();
  catalogDb = createPool('svc_catalog');
  notificationDb = createPool('svc_notification');
});
after(() => Promise.all([catalogDb.end(), notificationDb.end()]));

const stockEvent = (store: string, version: number, available: number) =>
  JSON.stringify({
    event_id: randomUUID(),
    type: 'stock.reserved',
    schema_version: 1,
    aggregate_id: `${store}:p1`,
    aggregate_version: version,
    occurred_at: new Date().toISOString(),
    correlation_id: 'test',
    payload: { reservation_id: randomUUID(), qty: 1, available },
  });

test('the read model ignores versions at or below the one applied', async () => {
  const store = `r-${randomUUID()}`;
  const model = new ReadModel(catalogDb);
  assert.equal(await model.apply(stockEvent(store, 5, 40)), true);
  assert.equal(await model.apply(stockEvent(store, 5, 99)), false, 'duplicate');
  assert.equal(await model.apply(stockEvent(store, 4, 99)), false, 'older');
  assert.equal(await model.apply(stockEvent(store, 6, 39)), true);
  assert.equal(await model.apply('not json'), false);
  assert.deepEqual(await model.list(store), [{ product_id: 'p1', name: 'Product p1', available: 39 }]);
});

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test('a stampede on a cold key loads once', async () => {
  let loads = 0;
  const cache = new Cache(async () => {
    loads += 1;
    await wait(20);
    return loads;
  });
  const values = await Promise.all(Array.from({ length: 500 }, () => cache.get('s')));
  assert.equal(loads, 1);
  assert.ok(values.every((v) => v === 1));
});

test('many invalidations share one refresh, and the old value is served meanwhile', async () => {
  let loads = 0;
  const cache = new Cache(async () => ++loads, 60_000, 30, 60_000);
  await cache.get('s');
  for (let i = 0; i < 100; i++) {
    cache.invalidate('s');
    assert.equal(await cache.get('s'), 1, 'too soon to reload');
  }
  await wait(40);
  assert.equal(await cache.get('s'), 1, 'served stale while refreshing');
  await wait(5);
  assert.equal(await cache.get('s'), 2);
  assert.equal(loads, 2);
});

test('a change that lands during a load is not lost, and a failed refresh serves the old value', async () => {
  let value = 'old';
  let fail = false;
  const cache = new Cache(
    async () => {
      const seen = value;
      await wait(20);
      if (fail) throw new Error('database down');
      return seen;
    },
    60_000,
    0,
    0,
  );
  const first = cache.get('s');
  value = 'new';
  cache.invalidate('s');
  assert.equal(await first, 'old');
  await wait(2);
  assert.equal(await cache.get('s'), 'new');
  fail = true;
  cache.invalidate('s');
  await wait(2);
  assert.equal(await cache.get('s'), 'new');
});

test('a redelivered order event notifies once', async () => {
  const notifier = new Notifier(notificationDb);
  const event = JSON.stringify({ event_id: randomUUID(), type: 'order.confirmed', correlation_id: 'test', payload: {} });
  const results = await Promise.all(Array.from({ length: 10 }, () => notifier.handle(event)));
  assert.equal(results.filter(Boolean).length, 1);
});
