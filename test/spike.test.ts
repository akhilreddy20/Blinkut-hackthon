import { prepareDatabase } from './setup';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type Redis from 'ioredis';
import { REDIS } from '../apps/gateway/admission';
import { createGateway } from '../apps/gateway/app';
import { signUserToken } from '../libs/common/auth';
import { Breaker, CircuitOpen } from '../libs/common/breaker';
import { gateKey } from '../libs/common/keys';
import { createRedis } from '../libs/common/redis';

/** Stands in for the services behind the gateway, so each refusal can be told apart. */
let reached = 0;
let delayMs = 0;
const upstream = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    reached += 1;
    setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{"version":1}'), delayMs);
  });
});

let gateway: NestExpressApplication;
let base: string;
let redis: Redis;

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const reserve = (store: string, user: string = randomUUID()) =>
  fetch(`${base}/api/cart/reserve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${signUserToken(user)}` },
    body: JSON.stringify({ store_id: store, product_id: 'p1', qty: 1 }),
  });
const flashStore = async () => {
  const store = `f-${randomUUID()}`;
  const res = await fetch(`${base}/api/eval/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ store_id: store, product_id: 'p1', stock: 10, users: 1 }),
  });
  assert.equal(res.status, 200);
  return store;
};
const retryAfter = (res: Response) => Number(res.headers.get('retry-after'));

before(async () => {
  process.env.AUTH_SECRET ??= 'test-secret';
  process.env.EVAL_ENABLED = 'true';
  await prepareDatabase();
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  Object.assign(process.env, { INVENTORY_URL: url, CATALOG_URL: url, CHECKOUT_URL: url });
  redis = createRedis();
  gateway = await createGateway();
  await gateway.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(gateway.getHttpServer().address() as AddressInfo).port}`;
});
beforeEach(() => {
  reached = 0;
  delayMs = 0;
  for (const name of ['RATE_LIMIT_BURST', 'RATE_LIMIT_PER_SECOND', 'WAITING_ROOM_RATE', 'WAITING_ROOM_BURST', 'QUEUE_IDLE_MS', 'MAX_IN_FLIGHT_RESERVE']) {
    delete process.env[name];
  }
});
after(async () => {
  await gateway?.close();
  redis?.disconnect();
  upstream.closeAllConnections();
  upstream.close();
});

test('one user is limited while others are not', async () => {
  process.env.RATE_LIMIT_BURST = '5';
  process.env.RATE_LIMIT_PER_SECOND = '1';
  const greedy = randomUUID();
  const replies = [];
  for (let i = 0; i < 8; i++) replies.push(await reserve('s-rate', greedy));
  assert.deepEqual(replies.map((r) => r.status), [200, 200, 200, 200, 200, 429, 429, 429]);
  assert.ok(retryAfter(replies[7]) >= 1);
  assert.equal((await reserve('s-rate')).status, 200);
});

test('a sold out product is 409 at once, without queueing or reaching Inventory', async () => {
  process.env.WAITING_ROOM_BURST = '0';
  const store = await flashStore();
  reached = 0;
  await redis.hset(gateKey(store, 'p1'), 'sold_out', '1');
  assert.equal((await reserve(store)).status, 409);
  assert.equal(reached, 0);
});

test('the waiting room admits at its rate and each caller keeps their place', async () => {
  process.env.WAITING_ROOM_BURST = '2';
  process.env.WAITING_ROOM_RATE = '2';
  const store = await flashStore();
  const [a, b, c, d] = Array.from({ length: 4 }, () => randomUUID());
  assert.equal((await reserve(store, a)).status, 200);
  assert.equal((await reserve(store, b)).status, 200);
  const queued = await reserve(store, c);
  assert.equal(queued.status, 429);
  assert.ok(retryAfter(queued) >= 1);
  assert.equal((await reserve(store, d)).status, 429);
  assert.equal((await reserve(store, a)).status, 200, 'already admitted');
  await wait(600); // one token: it belongs to the head of the line
  assert.equal((await reserve(store, d)).status, 429, 'd cannot jump ahead of c');
  assert.equal((await reserve(store, c)).status, 200);
  await wait(600);
  assert.equal((await reserve(store, d)).status, 200);
});

test('a caller who never comes back does not block the line, and setup empties it', async () => {
  process.env.WAITING_ROOM_BURST = '1';
  process.env.WAITING_ROOM_RATE = '1';
  process.env.QUEUE_IDLE_MS = '300';
  const store = await flashStore();
  assert.equal((await reserve(store)).status, 200);
  assert.equal((await reserve(store)).status, 429, 'abandons their place');
  const patient = randomUUID();
  assert.equal((await reserve(store, patient)).status, 429);
  await wait(1100);
  assert.equal((await reserve(store, patient)).status, 200);
  assert.equal((await reserve(store)).status, 429);
  await fetch(`${base}/api/eval/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ store_id: store, product_id: 'p1', stock: 10, users: 1 }),
  });
  assert.equal(await redis.zcard(`wr:{${store}:p1}:queue`), 0);
});

test('products that are not flash sales never queue', async () => {
  process.env.WAITING_ROOM_BURST = '0';
  assert.equal((await reserve(`plain-${randomUUID()}`)).status, 200);
});

test('an instance that did not run setup still fails closed once it has seen the flash product', async () => {
  const store = await flashStore();
  const other = await createGateway();
  try {
    await other.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${(other.getHttpServer().address() as AddressInfo).port}`;
    const viaOther = () =>
      fetch(`${url}/api/cart/reserve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${signUserToken(randomUUID())}` },
        body: JSON.stringify({ store_id: store, product_id: 'p1', qty: 1 }),
      });
    assert.equal((await viaOther()).status, 200);
    other.get<Redis>(REDIS).eval = () => Promise.reject(new Error('redis away'));
    const refused = await viaOther();
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), { error: 'waiting_room_unavailable' });
  } finally {
    await other.close();
  }
});

test('requests over the in-flight limit are shed with 429 and Retry-After', async () => {
  process.env.MAX_IN_FLIGHT_RESERVE = '5';
  delayMs = 200;
  const replies = await Promise.all(Array.from({ length: 20 }, () => reserve('s-shed')));
  const shed = replies.filter((r) => r.status === 429);
  assert.equal(replies.filter((r) => r.status === 200).length, 5);
  assert.equal(shed.length, 15);
  assert.equal(retryAfter(shed[0]), 1);
  assert.equal((await reserve('s-shed')).status, 200, 'slots are given back');
});

test('the product list is served while Inventory is down', async () => {
  const url = process.env.INVENTORY_URL;
  process.env.INVENTORY_URL = 'http://127.0.0.1:1';
  try {
    assert.equal((await reserve('s-down')).status, 429);
    assert.equal((await fetch(`${base}/api/stores/s-down/products`)).status, 200);
  } finally {
    process.env.INVENTORY_URL = url;
  }
});

test('a circuit opens after repeated failures, sends one probe, and closes on success', async () => {
  const breaker = new Breaker('t', 3, 50);
  let calls = 0;
  let healthy = false;
  const call = () =>
    breaker.run(async () => {
      calls += 1;
      await wait(10);
      if (!healthy) throw new Error('down');
      return 'ok';
    });
  for (let i = 0; i < 3; i++) await assert.rejects(call(), /down/);
  await assert.rejects(call(), CircuitOpen);
  assert.equal(calls, 3);
  await wait(60);
  healthy = true;
  const [probe, other] = await Promise.allSettled([call(), call()]);
  assert.equal(probe.status, 'fulfilled');
  assert.equal(other.status, 'rejected');
  assert.equal(await call(), 'ok');
});
