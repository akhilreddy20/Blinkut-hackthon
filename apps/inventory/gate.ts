import type Redis from 'ioredis';
import { log } from '../../libs/common/logger';

/**
 * A sold-out hint in front of Postgres. It can only reject early, never grant stock.
 * Writes carry the stock version so a slow, older write cannot close a reopened gate,
 * and the short TTL repairs the gate if a write is ever lost.
 */
const SET = `
local current = tonumber(redis.call('HGET', KEYS[1], 'version'))
if current and current > tonumber(ARGV[1]) then return 0 end
redis.call('HSET', KEYS[1], 'version', ARGV[1], 'sold_out', ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1`;

export const gateKey = (storeId: string, productId: string) => `gate:${storeId}:${productId}`;

export class Gate {
  constructor(
    private readonly redis: Redis,
    private readonly ttlMs = 2000,
  ) {}

  async isSoldOut(storeId: string, productId: string): Promise<boolean> {
    try {
      return (await this.redis.hget(gateKey(storeId, productId), 'sold_out')) === '1';
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'gate read failed, asking Postgres');
      return false;
    }
  }

  async record(storeId: string, productId: string, version: number, available: number): Promise<void> {
    try {
      await this.redis.eval(SET, 1, gateKey(storeId, productId), version, available === 0 ? 1 : 0, this.ttlMs);
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'gate write failed, TTL will repair it');
    }
  }
}
