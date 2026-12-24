import assert from 'node:assert/strict';
import { createServer, RequestListener, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { limitOutboundConnections, send } from '../libs/common/outbound';

async function withServer(handler: RequestListener, work: (url: string, connections: () => number) => Promise<void>) {
  let connections = 0;
  const server = createServer(handler);
  server.on('connection', () => (connections += 1));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    await work(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, () => connections);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('calls reuse a bounded number of connections per service', () =>
  withServer(
    (_req, res) => setTimeout(() => res.end('ok'), 20),
    async (url, connections) => {
      limitOutboundConnections(4);
      const calls = Array.from({ length: 40 }, () => send(url, { method: 'GET', headers: {}, timeoutMs: 5000 }));
      const replies = await Promise.all(calls);
      assert.ok(replies.every((r) => r.status === 200 && r.body.toString() === 'ok'));
      assert.equal(connections(), 4);
    },
  ));

test('time spent waiting for a free connection counts towards the timeout', () =>
  withServer(
    (_req, res) => setTimeout(() => res.end('ok'), 300),
    async (url) => {
      limitOutboundConnections(1);
      const call = () => send(url, { method: 'GET', headers: {}, timeoutMs: 450 });
      const [first, second] = await Promise.allSettled([call(), call()]);
      assert.equal(first.status, 'fulfilled');
      assert.equal(second.status, 'rejected');
      assert.equal((second as PromiseRejectedResult).reason.name, 'TimeoutError');
    },
  ));

test('replicas behind one name take turns, and calls skip one that is down', async () => {
  const served = new Map<string, number>();
  const replica = async (ip: string, port = 0) => {
    const server = createServer((_req, res) => {
      served.set(ip, (served.get(ip) ?? 0) + 1);
      res.end('ok');
    });
    await new Promise<void>((done) => server.listen(port, ip, done));
    return server;
  };
  const stop = (server: Server) => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  };
  const first = await replica('127.0.0.1');
  const { port } = first.address() as AddressInfo;
  const second = await replica('127.0.0.2', port);
  limitOutboundConnections(4, (_origin, _options, done) =>
    done(null, [
      { address: '127.0.0.1', ttl: 60_000, family: 4 },
      { address: '127.0.0.2', ttl: 60_000, family: 4 },
    ]),
  );
  // Windows takes about 2 s to report a refused connection.
  const call = () => send(`http://replicas.test:${port}/`, { method: 'POST', headers: {}, body: 'x', timeoutMs: 20_000 });
  try {
    for (let i = 0; i < 20; i++) await call();
    assert.deepEqual([served.get('127.0.0.1'), served.get('127.0.0.2')], [10, 10]);
    await stop(second);
    for (let i = 0; i < 4; i++) assert.equal((await call()).status, 200);
    assert.deepEqual([served.get('127.0.0.1'), served.get('127.0.0.2')], [14, 10]);
  } finally {
    await stop(first);
  }
  await assert.rejects(call(), { code: 'ECONNREFUSED' });
});
