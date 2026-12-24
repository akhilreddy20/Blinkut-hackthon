import { Agent, setGlobalDispatcher } from 'undici';
import { envInt } from './config';

/**
 * Bounds and reuses the connections this process opens to each other service. By default fetch
 * opens as many as there are requests in flight, and a busy Node server is slow to take up new
 * ones: requests then sit unread until the caller has given up. Extra requests wait here instead,
 * where their timeout still applies.
 */
export function limitOutboundConnections(perOrigin = envInt('HTTP_CONNECTIONS_PER_ORIGIN', 64)): void {
  setGlobalDispatcher(new Agent({ connections: perOrigin }));
}
