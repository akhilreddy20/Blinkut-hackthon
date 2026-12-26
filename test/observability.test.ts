import { prepareDatabase } from './setup';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createInventory } from '../apps/inventory/app';
import { createOpsServer } from '../apps/ops-mcp/server';
import { Sources } from '../apps/ops-mcp/sources';
import { errorTimeline, queryLogs, traceRequest } from '../apps/ops-mcp/tools';
import { parseTime, toIst } from '../apps/ops-mcp/time';
import { createPool } from '../libs/common/db';

let inventory: NestExpressApplication;
let base: string;

before(async () => {
  await prepareDatabase();
  inventory = await createInventory();
  await inventory.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(inventory.getHttpServer().address() as AddressInfo).port}`;
});
after(async () => {
  await inventory?.close();
  loki.close();
});

const scrape = async () => (await fetch(`${base}/metrics`)).text();
const value = (text: string, series: string) => Number(text.split('\n').find((l) => l.startsWith(series))?.split(' ').pop());

test('metrics count requests by route pattern and check the stock invariant in the database', async () => {
  await fetch(`${base}/internal/reservations/${randomUUID()}/paying`, { method: 'POST' });
  let text = await scrape();
  assert.doesNotMatch(await scrape(), /route="unmatched"/, 'scrapes are not counted');
  assert.match(text, /http_requests_total\{method="POST",route="\/internal\/reservations\/:id\/paying",status="400"\} 1/);
  assert.equal(value(text, 'inventory_oversold_units'), 0);
  assert.equal(value(text, 'inventory_stock_drift_units'), 0);
  assert.ok(text.includes('outbox_pending{outbox="inventory"}'));

  // Plant a broken row to show the gauges would catch it.
  const db = createPool('svc_inventory');
  const store = `m-${randomUUID()}`;
  await db.query("INSERT INTO inventory.stock (store_id, product_id, seeded, available) VALUES ($1, 'p1', 1, 1)", [store]);
  await db.query(
    `INSERT INTO inventory.reservations (id, user_id, store_id, product_id, epoch, qty, status, expires_at)
     VALUES ($1, $1, $2, 'p1', 1, 3, 'CONFIRMED', now())`,
    [randomUUID(), store],
  );
  text = await scrape();
  assert.equal(value(text, 'inventory_oversold_units'), 2);
  assert.equal(value(text, 'inventory_stock_drift_units'), 3);
  await db.query('DELETE FROM inventory.reservations WHERE store_id = $1', [store]);
  await db.query('DELETE FROM inventory.stock WHERE store_id = $1', [store]);
  await db.end();
});

test('times are IST', () => {
  const now = Date.parse('2026-12-24T15:00:00Z'); // 20:30 IST
  assert.equal(parseTime('20:03', now), Date.parse('2026-12-24T14:33:00Z'));
  assert.equal(parseTime('21:00', now), Date.parse('2026-12-23T15:30:00Z'), 'a future time means yesterday');
  assert.equal(parseTime('2026-12-24 20:03', now), Date.parse('2026-12-24T14:33:00Z'));
  assert.equal(parseTime('2026-12-24T14:33:00Z', now), Date.parse('2026-12-24T14:33:00Z'));
  assert.equal(toIst(Date.parse('2026-12-24T14:33:00Z')), '2026-12-24 20:03:00.000 IST');
  assert.throws(() => parseTime('yesterday', now));
});

/** Loki and Prometheus are stood in for here; `npm run obs:check` runs against the real ones. */
const correlation = 'corr-12345678';
const orderId = '99999999-9999-4999-8999-999999999999';
const at = Date.parse('2026-12-24T14:33:10Z');
const entry = (offset: number, body: object): [string, string] => [`${at + offset}000000`, JSON.stringify(body)];
let logs: [string, string][] = [];
const asked: string[] = [];
const loki = createServer((req, res) => {
  const url = new URL(req.url!, 'http://x');
  const query = url.searchParams.get('query') ?? '';
  asked.push(`${req.method} ${url.pathname} ${query}`);
  const inWindow = logs.filter(([t]) => BigInt(t) >= BigInt(url.searchParams.get('start')!) && BigInt(t) <= BigInt(url.searchParams.get('end')!));
  const result = url.pathname.startsWith('/loki') ? [{ stream: {}, values: query ? inWindow : [] }] : [];
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { result } }));
});
const sources = async () => {
  if (!loki.listening) await new Promise<void>((done) => loki.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(loki.address() as AddressInfo).port}`;
  return new Sources(url, url);
};
const now = at + 60_000;

test('error_timeline cites lines, and says when the evidence is insufficient', async () => {
  const s = await sources();
  logs = [];
  const empty = await errorTimeline(s, { around: '20:03' }, now);
  assert.match(empty, /INSUFFICIENT EVIDENCE/);

  logs = [entry(0, { level: 'error', service: 'checkout', msg: 'upstream request failed', correlation_id: correlation })];
  const found = await errorTimeline(s, { around: '20:03' }, now);
  assert.match(found, /2026-12-24 20:03 {2}1x checkout error "upstream request failed"/);
  assert.match(found, /\[L1\] 2026-12-24 20:03:10\.000 IST checkout error/);
  assert.match(found, /not a proven cause/);
  assert.ok(asked.every((q) => q.startsWith('GET ')), 'read only');
});

test('trace_request turns an order id into its whole flow', async () => {
  const s = await sources();
  logs = [
    entry(0, { level: 'info', service: 'checkout', msg: 'order changed', order_id: orderId, correlation_id: correlation }),
    entry(5, { level: 'info', service: 'notification', msg: 'notification sent', correlation_id: correlation }),
  ];
  asked.length = 0;
  const text = await traceRequest(s, { id: orderId }, now);
  assert.match(text, /Correlation ids: corr-12345678/);
  assert.match(text, /Services seen: checkout, notification/);
  assert.ok(asked[1].includes(`${orderId}|${correlation}`));
  await assert.rejects(traceRequest(s, { id: 'x"} |= "' }, now), /id must be/);
});

test('contains text cannot break out of the log query', async () => {
  const s = await sources();
  asked.length = 0;
  await queryLogs(s, { contains: '" } or {a="b' }, now);
  assert.ok(asked[0].includes(String.raw`|= "\" } or {a=\"b"`));
});

test('the MCP server offers the four read-only tools', async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createOpsServer(await sources());
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['error_timeline', 'query_logs', 'query_metrics', 'trace_request']);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint));
  const result = await client.callTool({ name: 'query_metrics', arguments: { query: 'up', from: 'nonsense' } });
  assert.equal(result.isError, true);
  await client.close();
});

test('a line Loki holds in two streams is counted once', async () => {
  const line: [string, string] = ['1798199190559405120', JSON.stringify({ level: 'warn', service: 'checkout', msg: 'once' })];
  const server = createServer((_req, res) => {
    const result = [{ stream: { __stream_shard__: '1' }, values: [line] }, { stream: {}, values: [line] }];
    res.end(JSON.stringify({ data: { result } }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const lines = await new Sources(url, url).logs('{}', 0, 1, 10);
  server.close();
  assert.equal(lines.length, 1);
});
