import type { Response } from 'express';
import { env, envInt } from '../../libs/common/config';
import { correlationId, CORRELATION_HEADER } from '../../libs/common/context';
import { log } from '../../libs/common/logger';

const UPSTREAMS = {
  catalog: () => env('CATALOG_URL', 'http://127.0.0.1:3001'),
  inventory: () => env('INVENTORY_URL', 'http://127.0.0.1:3002'),
  checkout: () => env('CHECKOUT_URL', 'http://127.0.0.1:3003'),
};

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
    const upstream = await fetch(UPSTREAMS[request.upstream]() + request.path, {
      method: request.method,
      headers,
      body: request.body as BodyInit | undefined,
      signal: AbortSignal.timeout(envInt('UPSTREAM_TIMEOUT_MS', 2000)),
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    for (const name of ['content-type', 'retry-after']) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    res.status(upstream.status).end(body);
  } catch (err) {
    log.error({ err, upstream: request.upstream }, 'upstream request failed');
    res.setHeader('retry-after', '1');
    res.status(request.onFailure ?? 503).json({ error: 'upstream_unavailable' });
  }
}
