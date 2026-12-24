import { Inject, Injectable, Module, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { envInt } from '../../libs/common/config';
import { DB } from '../../libs/common/db';
import { CoreModule, createApp } from '../../libs/common/http';
import { log } from '../../libs/common/logger';
import { Metrics } from '../../libs/common/metrics';
import { inventoryMetrics } from './metrics';
import { startRelay } from '../../libs/common/relay-workers';
import { createRedis } from '../../libs/common/redis';
import { Gate } from './gate';
import { InventoryController } from './inventory.controller';
import { InventoryService } from './inventory.service';

const REDIS = Symbol('REDIS');

@Injectable()
class Relay implements OnApplicationBootstrap, OnApplicationShutdown {
  private stop: () => Promise<void> = async () => {};
  constructor(
    @Inject(DB) private readonly db: Pool,
    @Inject(Metrics) private readonly metrics: Metrics,
  ) {}
  onApplicationBootstrap() {
    inventoryMetrics(this.metrics, this.db);
    this.stop = startRelay(this.db, 'inventory');
  }
  async onApplicationShutdown() {
    await this.stop();
  }
}

/** Every instance may run this: SKIP LOCKED keeps them off each other's rows. */
@Injectable()
class Sweeper implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(
    private readonly inventory: InventoryService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  onApplicationBootstrap() {
    const interval = envInt('SWEEP_INTERVAL_MS', 1000);
    if (interval > 0) this.schedule(interval);
  }

  private schedule(interval: number) {
    this.timer = setTimeout(() => {
      this.running = this.inventory
        .sweepExpired()
        .then((released) => {
          if (released) log.info({ released }, 'expired reservations released');
        })
        .catch((err) => log.error({ err }, 'sweep failed'))
        .finally(() => {
          if (!this.stopped) this.schedule(interval);
        });
    }, interval);
  }

  async onApplicationShutdown() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
    this.redis.disconnect();
  }
}

@Module({
  imports: [CoreModule.forService('svc_inventory')],
  controllers: [InventoryController],
  providers: [
    { provide: REDIS, useFactory: createRedis },
    {
      provide: InventoryService,
      inject: [DB, REDIS],
      useFactory: (db: Pool, redis: Redis) =>
        new InventoryService(db, new Gate(redis), envInt('HOLD_SECONDS', 120), envInt('PAYMENT_SECONDS', 300)),
    },
    Sweeper,
    Relay,
  ],
})
class InventoryModule {}

export const createInventory = () => createApp(InventoryModule);
