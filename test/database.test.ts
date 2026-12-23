import './setup';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Pool } from 'pg';
import { migrate, SERVICE_ROLES } from '../apps/migrate/migrate';
import { createPool } from '../libs/common/db';
import { prepareDatabase } from './setup';

const pools = new Map<string, Pool>();
const pool = (role: string) => pools.get(role)!;

before(async () => {
  await prepareDatabase();
  for (const role of SERVICE_ROLES) pools.set(role, createPool(role));
});
after(async () => {
  await Promise.all([...pools.values()].map((p) => p.end()));
});

test('running migrations again applies nothing', async () => {
  assert.deepEqual(await migrate(), []);
});

test('a service role cannot read or write another schema', async () => {
  await pool('svc_inventory').query('SELECT count(*) FROM inventory.stock');
  await assert.rejects(pool('svc_checkout').query('SELECT * FROM inventory.stock'), { code: '42501' });
  await assert.rejects(pool('svc_catalog').query('DELETE FROM checkout.orders'), { code: '42501' });
  await assert.rejects(pool('svc_gateway').query('SELECT * FROM inventory.reservations'), { code: '42501' });
});

test('the database itself refuses negative stock', async () => {
  await assert.rejects(
    pool('svc_inventory').query(
      "INSERT INTO inventory.stock (store_id, product_id, seeded, available) VALUES ('t', 'neg', 1, -1)",
    ),
    { code: '23514' },
  );
});
