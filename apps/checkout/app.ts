import { Inject, Injectable, Module, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import express from 'express';
import type { Pool } from 'pg';
import { env, envInt } from '../../libs/common/config';
import { DB } from '../../libs/common/db';
import { CoreModule, createApp } from '../../libs/common/http';
import { startRelay } from '../../libs/common/relay-workers';
import { startWorker } from '../../libs/common/worker';
import { CheckoutController } from './checkout.controller';
import { CheckoutService } from './checkout.service';
import { InventoryClient, PaymentsClient } from './clients';

@Injectable()
class Workers implements OnApplicationBootstrap, OnApplicationShutdown {
  private stops: (() => Promise<void>)[] = [];

  constructor(
    @Inject(CheckoutService) private readonly service: CheckoutService,
    @Inject(DB) private readonly db: Pool,
  ) {}

  onApplicationBootstrap() {
    const interval = envInt('WORKER_INTERVAL_MS', 500);
    this.stops = [
      startRelay(this.db, 'checkout'),
      startWorker('webhook-inbox', interval, () => this.service.processInbox()),
      startWorker('reconciler', interval && envInt('RECONCILE_INTERVAL_MS', 5000), () =>
        this.service.reconcile(envInt('RECONCILE_AFTER_SECONDS', 10)),
      ),
    ];
  }

  async onApplicationShutdown() {
    await Promise.all(this.stops.map((stop) => stop()));
  }
}

@Module({
  imports: [CoreModule.forService('svc_checkout')],
  controllers: [CheckoutController],
  providers: [
    {
      provide: CheckoutService,
      inject: [DB],
      useFactory: (db: Pool) =>
        new CheckoutService(db, new InventoryClient(), new PaymentsClient(), envInt('DEFAULT_PRICE_PAISE', 9900)),
    },
    Workers,
  ],
})
class CheckoutModule {}

export function createCheckout() {
  env('WEBHOOK_SECRET');
  return createApp(CheckoutModule, (app) => {
    app.use('/internal/payments/webhook', express.raw({ type: () => true, limit: '64kb' }));
  });
}
