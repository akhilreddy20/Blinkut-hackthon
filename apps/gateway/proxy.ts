import type { Response } from 'express';
import { Breaker, CircuitOpen } from '../../libs/common/breaker';
import { env, envInt } from '../../libs/common/config';
import { correlationId, CORRELATION_HEADER } from '../../libs/common/context';
import { log } from '../../libs/common/logger';
import { send } from '../../libs/common/outbound';

const UPSTREAMS = {
  catalog: () => env('CATALOG_URL', 'http://127.0.0.1:3001'),
  inventory: () => env('INVENTORY_URL', 'http://127.0.0.1:3002'),
  checkout: () => env('CHECKOUT_URL', 'http://127.0.0.1:3003'),
};

const breakers = {
  catalog: new Breaker('catalog'),
  inventory: new Breaker('inventory'),
  checkout: new Breaker('checkout'),
};

export const openCircuits = (): [Record<string, string>, number][] =>
  Object.entries(breakers).map(([dependency, breaker]) => [{ dependency }, breaker.isOpen ? 1 : 0]);

interface Forward {
  upstream: keyof typeof UPSTREAMS;
  method: 'GET' | 'POST';
  path: string;
  /** Built here from scratch: nothing the client sent is copied by default. */
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Reserve must answer 429 rather than 503 when the service cannot take the request. */
  onFailure?: 429 | 503;
}

export async function forward(res: Response, request: Forward): Promise<void> {
  const headers: Record<string, string> = { ...request.headers, [CORRELATION_HEADER]: correlationId() ?? '' };
  if (request.body !== undefined) headers['content-type'] ??= 'application/json';
  try {
    // 429 is the service shedding on purpose, not a sign that it is broken.
    const reply = await breakers[request.upstream].run(
      () =>
        send(UPSTREAMS[request.upstream]() + request.path, {
          method: request.method,
          headers,
          body: request.body,
          timeoutMs: envInt('UPSTREAM_TIMEOUT_MS', 5000),
        }),
      ({ status }) => status >= 500,
    );
    for (const name of ['content-type', 'retry-after']) {
      const value = reply.headers[name];
      if (value) res.setHeader(name, value);
    }
    res.status(reply.status).end(reply.body);
  } catch (err) {
    if (!(err instanceof CircuitOpen)) log.error({ err, upstream: request.upstream }, 'upstream request failed');
    res.setHeader('retry-after', '1');
    res.status(request.onFailure ?? 503).json({ error: 'upstream_unavailable' });
  }
}
