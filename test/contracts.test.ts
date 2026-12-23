import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { envelopeSchema, ReserveRequest } from '../libs/contracts';
import { renderSchemas } from '../libs/contracts/json-schema';

test('committed JSON Schemas match the TypeScript contracts', () => {
  for (const [file, expected] of Object.entries(renderSchemas())) {
    assert.equal(readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), expected, `${file} is stale: npm run schemas`);
  }
});

test('OpenAPI lists every contract path', () => {
  const spec = readFileSync('docs/openapi.yaml', 'utf8');
  for (const path of [
    '/api/stores/{storeId}/products:',
    '/api/cart/reserve:',
    '/api/checkout:',
    '/api/payments/webhook:',
    '/api/orders/{id}:',
    '/api/eval/setup:',
  ]) {
    assert.ok(spec.includes(path), path);
  }
});

test('reserve rejects ids that would break the event key, and bad quantities', () => {
  const ok = { store_id: 's1', product_id: 'p1', qty: 1 };
  assert.ok(ReserveRequest.safeParse(ok).success);
  for (const patch of [{ store_id: 'a:b' }, { qty: 0 }, { qty: -1 }, { qty: 1.5 }, { qty: '1' }]) {
    assert.ok(!ReserveRequest.safeParse({ ...ok, ...patch }).success, JSON.stringify(patch));
  }
});

test('a stock event validates, and one without the absolute stock does not', () => {
  const event = {
    event_id: '00000000-0000-4000-8000-000000000001',
    type: 'stock.reserved',
    schema_version: 1,
    aggregate_id: 's1:p1',
    aggregate_version: 2,
    occurred_at: '2026-01-01T20:00:00+05:30',
    correlation_id: 'abc',
    payload: { reservation_id: '00000000-0000-4000-8000-000000000002', qty: 1, available: 9 },
  };
  assert.ok(envelopeSchema('stock.reserved').safeParse(event).success);
  const { available, ...payload } = event.payload;
  assert.ok(!envelopeSchema('stock.reserved').safeParse({ ...event, payload }).success);
});
