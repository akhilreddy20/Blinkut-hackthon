import './setup';
import assert from 'node:assert/strict';
import { createServer, IncomingHttpHeaders } from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createGateway } from '../apps/gateway/app';
import { createCheckout } from '../apps/checkout/app';
import { signUserToken } from '../libs/common/auth';
import { prepareDatabase } from './setup';

/** Records what the gateway actually sends downstream. */
type Seen = { url?: string; headers: IncomingHttpHeaders; body: Buffer };
let seen: Seen | undefined;
let calls: Seen[] = [];
const recorder = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    seen = { url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
    calls.push(seen);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"version":7}');
  });
});

let gateway: NestExpressApplication;
let checkout: NestExpressApplication;
let base: string;

const urlOf = (server: { address(): unknown }) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const post = (path: string, body: string, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
const bearer = () => ({ authorization: `Bearer ${signUserToken('11111111-1111-4111-8111-111111111111')}` });
const reserveBody = JSON.stringify({ store_id: 's1', product_id: 'p1', qty: 1 });

before(async () => {
  process.env.AUTH_SECRET ??= 'test-secret';
  // Each test starts with a closed circuit even after the unreachable-service test.
  process.env.BREAKER_FAILURES = '1000';
  await prepareDatabase();
  await new Promise<void>((done) => recorder.listen(0, '127.0.0.1', done));
  checkout = await createCheckout();
  await checkout.listen(0, '127.0.0.1');
  gateway = await createGateway();
  await gateway.listen(0, '127.0.0.1');
  base = urlOf(gateway.getHttpServer());
});
beforeEach(() => {
  seen = undefined;
  calls = [];
  process.env.CATALOG_URL = urlOf(recorder);
  process.env.EVAL_ENABLED = 'true';
  process.env.INVENTORY_URL = urlOf(recorder);
  process.env.CHECKOUT_URL = urlOf(recorder);
});
after(async () => {
  await gateway?.close();
  await checkout?.close();
  recorder.close();
});

test('reserve without a valid token is 401 and never reaches Inventory', async () => {
  for (const headers of [{}, { authorization: 'Bearer nonsense' }]) {
    assert.equal((await post('/api/cart/reserve', reserveBody, headers as Record<string, string>)).status, 401);
  }
  assert.equal(seen, undefined);
});

test('the user id comes from the token, never from a client header', async () => {
  const res = await post('/api/cart/reserve', reserveBody, {
    ...bearer(),
    'x-user-id': 'someone-else',
    'x-correlation-id': 'trace-12345678',
  });
  assert.equal(res.status, 200);
  assert.equal(seen?.headers['x-user-id'], '11111111-1111-4111-8111-111111111111');
  assert.equal(seen?.headers['x-correlation-id'], 'trace-12345678');
  assert.equal(res.headers.get('x-correlation-id'), 'trace-12345678');
});

test('an unsafe correlation id is replaced', async () => {
  const res = await post('/api/cart/reserve', reserveBody, { ...bearer(), 'x-correlation-id': 'a b"c' });
  assert.match(res.headers.get('x-correlation-id') ?? '', /^[0-9a-f-]{36}$/);
});

test('invalid bodies and a missing Idempotency-Key are 400', async () => {
  assert.equal((await post('/api/cart/reserve', '{"qty":0}', bearer())).status, 400);
  assert.equal((await post('/api/cart/reserve', '{not json', bearer())).status, 400);
  const body = JSON.stringify({ reservation_id: '22222222-2222-4222-8222-222222222222' });
  assert.equal((await post('/api/checkout', body, bearer())).status, 400);
});

test('the webhook body is forwarded byte for byte with its signature', async () => {
  const raw = '{ "b":1,  "a":"\u20b9" }\n';
  for (const type of ['application/json', 'text/plain']) {
    await post('/api/payments/webhook', raw, { 'content-type': type, 'x-signature': 't=1,v1=ab' });
    assert.ok(seen?.body.equals(Buffer.from(raw)), type);
    assert.equal(seen?.headers['x-signature'], 't=1,v1=ab');
  }
});

test('reserve answers 429 with Retry-After when Inventory is unreachable', async () => {
  process.env.INVENTORY_URL = 'http://127.0.0.1:1';
  const res = await post('/api/cart/reserve', reserveBody, bearer());
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '1');
});

test("an unknown order is 404 through the real service", async () => {
  process.env.CHECKOUT_URL = urlOf(checkout.getHttpServer());
  const res = await fetch(`${base}/api/orders/22222222-2222-4222-8222-222222222222`, { headers: bearer() });
  assert.equal(res.status, 404);
});

test('eval setup returns working tokens, and is 404 when disabled', async () => {
  const body = JSON.stringify({ store_id: 's1', product_id: 'p1', stock: 10, users: 500 });
  const res = await post('/api/eval/setup', body);
  assert.equal(res.status, 200);
  const { users } = (await res.json()) as { users: { id: string; token: string }[] };
  assert.equal(new Set(users.map((u) => u.id)).size, 500);
  assert.deepEqual(
    calls.map((c) => [c.url, JSON.parse(String(c.body))]),
    [
      ['/internal/reset', { store_id: 's1', product_id: 'p1', stock: 10 }],
      ['/internal/reset', { store_id: 's1', product_id: 'p1', available: 10, version: 7 }],
    ],
  );
  const used = await post('/api/cart/reserve', reserveBody, { authorization: `Bearer ${users[499].token}` });
  assert.equal(used.status, 200);
  assert.equal(seen?.headers['x-user-id'], users[499].id);

  process.env.EVAL_ENABLED = 'false';
  assert.equal((await post('/api/eval/setup', body)).status, 404);
  assert.equal((await post('/api/eval/setup', 'junk', { 'content-type': 'text/plain' })).status, 404);
});
