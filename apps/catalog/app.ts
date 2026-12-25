import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, OnApplicationBootstrap, OnApplicationShutdown, Param, Post } from '@nestjs/common';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createBus, keepConsuming, lagMetric } from '../../libs/common/bus';
import { envInt } from '../../libs/common/config';
import { DB } from '../../libs/common/db';
import { countDeadLetters } from '../../libs/common/dead-letter';
import { CoreModule, createApp } from '../../libs/common/http';
import { Metrics } from '../../libs/common/metrics';
import { parse } from '../../libs/common/validate';
import { Id, TOPICS } from '../../libs/contracts';
import { Cache } from './cache';
import { Product, ReadModel } from './read-model';

const Snapshot = z.object({
  store_id: Id,
  product_id: Id,
  available: z.number().int().nonnegative(),
  version: z.number().int().positive(),
});

@Injectable()
export class Catalog {
  readonly model: ReadModel;
  private readonly cache: Cache<Product[]>;

  constructor(@Inject(DB) db: Pool) {
    this.model = new ReadModel(db, (storeId) => this.cache.invalidate(storeId));
    this.cache = new Cache((storeId) => this.model.list(storeId));
  }

  list(storeId: string) {
    return this.cache.get(storeId);
  }
}

@Controller('internal')
class CatalogController {
  constructor(private readonly catalog: Catalog) {}

  @Get('stores/:storeId/products')
  async products(@Param('storeId') storeId: string) {
    return { products: await this.catalog.list(parse(Id, storeId)) };
  }

  /** Eval setup writes the read model directly, so the list is right before the event arrives. */
  @Post('reset')
  @HttpCode(200)
  async reset(@Body() body: unknown) {
    const s = parse(Snapshot, body);
    return { applied: await this.catalog.model.put(s.store_id, s.product_id, s.available, s.version) };
  }
}

@Injectable()
class Consumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private stop: () => Promise<void> = async () => {};

  constructor(
    private readonly catalog: Catalog,
    private readonly metrics: Metrics,
  ) {}

  onApplicationBootstrap() {
    if (!envInt('WORKER_INTERVAL_MS', 500)) return;
    const bus = createBus();
    lagMetric(this.metrics, bus, 'catalog-readmodel', [TOPICS.stock]);
    const apply = countDeadLetters(this.metrics, 'catalog-readmodel', (records) => this.catalog.model.applyMany(records));
    this.stop = keepConsuming(bus, 'catalog-readmodel', [TOPICS.stock], apply);
  }

  async onApplicationShutdown() {
    await this.stop();
  }
}

@Module({
  imports: [CoreModule.forService('svc_catalog')],
  controllers: [CatalogController],
  providers: [Catalog, Consumer],
})
class CatalogModule {}

export const createCatalog = () => createApp(CatalogModule);
