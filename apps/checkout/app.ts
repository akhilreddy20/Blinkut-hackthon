import { Inject, Injectable, Module, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import express from 'express';
import type { Pool } from 'pg';
import { env, envInt } from '../../libs/common/config';
import { DB } from '../../libs/common/db';
import { CoreModule, createApp } from '../../libs/common/http';
import { Metrics } from '../../libs/common/metrics';
import { outboxMetrics } from '../../libs/common/outbox-metrics';
import { startRelay } from '../../libs/common/relay-workers';
import { startWorker } from '../../libs/common/worker';
import { CheckoutController } from './checkout.controller';
import { CheckoutService } from './checkout.service';
import { InventoryClient, PaymentsClient } from './clients';

const INBOX_BATCH = 20;

@Injectable()
class Workers implements OnApplicationBootstrap, OnApplicationShutdown {
  private stops: (() => Promise<void>)[] = [];

  constructor(
    @Inject(CheckoutService) private readonly service: CheckoutService,
    @Inject(DB) private readonly db: Pool,
    @Inject(Metrics) private readonly metrics: Metrics,
  ) {}

  onApplicationBootstrap() {
    const interval = envInt('WORKER_INTERVAL_MS', 500);
    outboxMetrics(this.metrics, this.db, 'checkout');
    const count = async (sql: string) => (await this.db.query(sql)).rows;
    this.metrics.gauge('checkout_orders', 'Orders by status', ['status'], async () =>
      (await count('SELECT status, count(*) AS n FROM checkout.orders GROUP BY status')).map((r) => [{ status: r.status }, Number(r.n)]),
    );
    this.metrics.gauge('webhook_inbox_pending', 'Queue depth: stored webhooks not yet applied', [], async () => [
      [{}, Number((await count('SELECT count(*) AS n FROM checkout.webhook_inbox WHERE processed_at IS NULL'))[0].n)],
    ]);
    this.stops = [
      startRelay(this.db, 'checkout'),
      // For what was not applied on arrival. After an outage, full batches follow each other without a pause.
      startWorker('webhook-inbox', interval, async () => {
        while ((await this.service.processInbox(INBOX_BATCH)) === INBOX_BATCH);
      }),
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
