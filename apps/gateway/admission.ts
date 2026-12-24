import { HttpException, Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import type Redis from 'ioredis';
import type { Response } from 'express';
import { envInt } from '../../libs/common/config';
import { gateKey } from '../../libs/common/keys';
import { log } from '../../libs/common/logger';
import { Metrics } from '../../libs/common/metrics';
import { openCircuits } from './proxy';

export const REDIS = Symbol('REDIS');

/** Token bucket. Returns 0 if allowed, otherwise the milliseconds until a token is free. */
const BUCKET = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local rate, burst = tonumber(ARGV[1]), tonumber(ARGV[2])
local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = math.min(burst, (tonumber(b[1]) or burst) + (now - (tonumber(b[2]) or now)) * rate / 1000)
local wait = 0
if tokens >= 1 then tokens = tokens - 1 else wait = math.ceil((1 - tokens) * 1000 / rate) end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(burst * 1000 / rate) + 1000)
return wait`;

/**
 * Waiting room, one per flash product. Tokens refill at the admission rate; the first
 * floor(tokens) places in line may enter. Everyone else keeps their place and is told when
 * to come back. Callers who stop coming back are dropped so they cannot block the line.
 * Returns -1 if the product is not a flash sale, 0 if admitted, otherwise the seconds to wait.
 * KEYS: flag, queue, last seen, sequence, bucket, admitted
 */
const QUEUE = `
if redis.call('EXISTS', KEYS[1]) == 0 and ARGV[5] == '0' then return -1 end
local user, rate, burst, idle = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
if redis.call('SISMEMBER', KEYS[6], user) == 1 then return 0 end
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)

local gone = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now - idle, 'LIMIT', 0, 500)
if #gone > 0 then
  redis.call('ZREM', KEYS[2], unpack(gone))
  redis.call('ZREM', KEYS[3], unpack(gone))
end

local b = redis.call('HMGET', KEYS[5], 'tokens', 'ts')
local tokens = math.min(burst, (tonumber(b[1]) or burst) + (now - (tonumber(b[2]) or now)) * rate / 1000)

local rank = redis.call('ZRANK', KEYS[2], user)
local ahead = rank or redis.call('ZCARD', KEYS[2])
local wait = 0
if ahead < math.floor(tokens) then
  tokens = tokens - 1
  redis.call('ZREM', KEYS[2], user)
  redis.call('ZREM', KEYS[3], user)
  redis.call('SADD', KEYS[6], user)
  redis.call('PEXPIRE', KEYS[6], 600000)
else
  if not rank then redis.call('ZADD', KEYS[2], redis.call('INCR', KEYS[4]), user) end
  redis.call('ZADD', KEYS[3], now, user)
  wait = math.min(10, math.max(1, math.ceil((ahead + 1 - tokens) / rate)))
  for i = 2, 4 do redis.call('PEXPIRE', KEYS[i], 600000) end
end
redis.call('HSET', KEYS[5], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[5], 600000)
return wait`;

const roomKeys = (storeId: string, productId: string) =>
  ['flash', 'queue', 'seen', 'seq', 'bucket', 'admitted'].map((part) => `wr:{${storeId}:${productId}}:${part}`);

const tooMany = (error: string, retryAfterSeconds: number, res: Response) => {
  res.setHeader('retry-after', String(retryAfterSeconds));
  return new HttpException({ error }, 429);
};

@Injectable()
export class Admission implements OnApplicationShutdown {
  /** Products known to be flash sales. Used to stay shut for them when Redis is away. */
  private readonly flash = new Set((process.env.FLASH_PRODUCTS ?? '').split(',').filter(Boolean));
  private readonly inFlight = new Map<string, number>();

  private readonly refused;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    metrics: Metrics,
  ) {
    this.refused = metrics.counter('gateway_refused_total', 'Requests turned away before a service', ['route', 'reason']);
    metrics.gauge('waiting_room_depth', 'Queue depth: callers waiting per flash product', ['product'], async () =>
      Promise.all(
        [...this.flash].map(async (item): Promise<[Record<string, string>, number]> => {
          const [storeId, productId] = item.split(':');
          return [{ product: item }, await this.redis.zcard(roomKeys(storeId, productId)[1])];
        }),
      ),
    );
    metrics.gauge('circuit_open', '1 while calls to a dependency are being refused', ['dependency'], async () => openCircuits());
  }

  private refuse(route: string, reason: string, retryAfterSeconds: number, res: Response) {
    this.refused.inc({ route, reason });
    return tooMany(reason, retryAfterSeconds, res);
  }

  soldOut(route: string) {
    this.refused.inc({ route, reason: 'sold_out' });
  }

  /** Per user, with a far higher ceiling per address: a load generator may use one IP. */
  async rateLimit(route: string, userId: string, ip: string, res: Response): Promise<void> {
    const limits = [
      [`rl:${route}:u:${userId}`, envInt('RATE_LIMIT_PER_SECOND', 10), envInt('RATE_LIMIT_BURST', 50)],
      [`rl:ip:${ip}`, envInt('IP_RATE_LIMIT_PER_SECOND', 10_000), envInt('IP_RATE_LIMIT_BURST', 20_000)],
    ] as const;
    for (const [key, rate, burst] of limits) {
      let wait = 0;
      try {
        wait = Number(await this.redis.eval(BUCKET, 1, key, rate, burst));
      } catch (err) {
        // Fails open: the concurrency limit and Postgres still protect the system.
        log.warn({ err: (err as Error).message }, 'rate limiter unavailable');
      }
      if (wait > 0) throw this.refuse(route, 'rate_limited', Math.ceil(wait / 1000), res);
    }
  }

  async isSoldOut(storeId: string, productId: string): Promise<boolean> {
    try {
      return (await this.redis.hget(gateKey(storeId, productId), 'sold_out')) === '1';
    } catch {
      return false;
    }
  }

  async waitingRoom(storeId: string, productId: string, userId: string, res: Response): Promise<void> {
    const item = `${storeId}:${productId}`;
    let wait: number;
    try {
      wait = Number(
        await this.redis.eval(
          QUEUE, 6, ...roomKeys(storeId, productId),
          userId,
          envInt('WAITING_ROOM_RATE', 500),
          envInt('WAITING_ROOM_BURST', 1000),
          envInt('QUEUE_IDLE_MS', 30_000),
          this.flash.has(item) ? '1' : '0',
        ),
      );
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'waiting room unavailable');
      // Fails closed for flash products, so an outage cannot drop the queue on the database.
      if (this.flash.has(item)) throw this.refuse('reserve', 'waiting_room_unavailable', 1, res);
      return;
    }
    // Any instance may have run eval setup, so each learns flash products from Redis.
    if (wait >= 0) this.flash.add(item);
    if (wait > 0) {
      throw this.refuse('reserve', 'waiting_room', wait, res);
    }
  }

  /** Marks a product as a flash sale and forgets its old queue. */
  async openRoom(storeId: string, productId: string): Promise<void> {
    const [flag, ...rest] = roomKeys(storeId, productId);
    await this.redis.multi().del(...rest).set(flag, '1').exec();
    this.flash.add(`${storeId}:${productId}`);
  }

  /** Runs `work` unless this instance already has `limit` of this kind in flight. No queueing. */
  async bounded<T>(route: string, limit: number, res: Response, work: () => Promise<T>): Promise<T> {
    const running = this.inFlight.get(route) ?? 0;
    if (running >= limit) throw this.refuse(route, 'busy', 1, res);
    this.inFlight.set(route, running + 1);
    try {
      return await work();
    } finally {
      this.inFlight.set(route, this.inFlight.get(route)! - 1);
    }
  }

  onApplicationShutdown() {
    this.redis.disconnect();
  }
}
