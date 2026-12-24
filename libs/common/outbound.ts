import type { IncomingHttpHeaders } from 'node:http';
import { Agent, interceptors, request, setGlobalDispatcher } from 'undici';
import { envInt } from './config';

/**
 * How this process reaches the other services.
 *
 * Connections are reused, and limited for each replica. By default as many are opened as there are
 * requests in flight, and a busy Node server is slow to take up new ones: requests then sit unread
 * until the caller has given up. Extra requests wait here instead, where their timeout still applies.
 *
 * A service name that stands for several replicas is looked up every second and its replicas take
 * turns. Without this most requests go to whichever replica got the first connection.
 */
export function limitOutboundConnections(
  perReplica = envInt('HTTP_CONNECTIONS_PER_REPLICA', 64),
  /** Test hook: answers instead of DNS. */
  lookup?: NonNullable<Parameters<typeof interceptors.dns>[0]>['lookup'],
): void {
  const agent = new Agent({ connections: perReplica });
  setGlobalDispatcher(agent.compose(interceptors.dns({ dualStack: false, affinity: 4, maxTTL: 1000, lookup })));
}

export interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

interface Call {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string | Buffer;
  timeoutMs: number;
}

/** The connection was never made, so no service saw the request: safe to repeat, even a POST. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'EHOSTUNREACH']);
const ATTEMPTS = 3;

/** Calls another service. Used on the hot paths instead of fetch, which costs far more CPU per request. */
export async function send(url: string, { method, headers, body, timeoutMs }: Call): Promise<Reply> {
  // Covers the whole call: every attempt, and any wait for a free connection.
  const signal = AbortSignal.timeout(timeoutMs);
  for (let attempt = 1; ; attempt++) {
    try {
      const reply = await request(url, { method, headers, body, signal });
      return { status: reply.statusCode, headers: reply.headers, body: Buffer.from(await reply.body.arrayBuffer()) };
    } catch (err) {
      // One replica may be restarting while the next is fine.
      if (attempt === ATTEMPTS || !NEVER_SENT.has((err as { code?: string }).code ?? '')) throw err;
    }
  }
}
