import Redis from 'ioredis';
import { env } from './config';
import { log } from './logger';

/** Fails fast when Redis is away: callers treat it as a hint and carry on without it. */
export function createRedis(): Redis {
  const client = new Redis(env('REDIS_URL', 'redis://127.0.0.1:56379'), {
    maxRetriesPerRequest: 1,
    commandTimeout: 200,
  });
  client.on('error', (err) => log.warn({ err: err.message }, 'redis error'));
  return client;
}
