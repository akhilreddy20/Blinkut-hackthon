import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { limitOutboundConnections } from '../libs/common/outbound';

test('fetch reuses a bounded number of connections per service', async () => {
  let connections = 0;
  const server = createServer((_req, res) => setTimeout(() => res.end('ok'), 20));
  server.on('connection', () => (connections += 1));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  limitOutboundConnections(4);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const replies = await Promise.all(Array.from({ length: 40 }, async () => (await fetch(url)).text()));
    assert.equal(replies.length, 40);
    assert.equal(connections, 4);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
