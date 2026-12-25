import { Inject, Injectable, Module, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import type { Pool } from 'pg';
import { createBus, keepConsuming, lagMetric } from '../../libs/common/bus';
import { envInt } from '../../libs/common/config';
import { DB } from '../../libs/common/db';
import { countDeadLetters, each } from '../../libs/common/dead-letter';
import { CoreModule, createApp } from '../../libs/common/http';
import { Metrics } from '../../libs/common/metrics';
import { TOPICS } from '../../libs/contracts';
import { Notifier } from './notifier';

@Injectable()
class Consumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private stop: () => Promise<void> = async () => {};

  constructor(
    @Inject(DB) private readonly db: Pool,
    @Inject(Metrics) private readonly metrics: Metrics,
  ) {}

  onApplicationBootstrap() {
    if (!envInt('WORKER_INTERVAL_MS', 500)) return;
    const notifier = new Notifier(this.db);
    const bus = createBus();
    lagMetric(this.metrics, bus, 'notification', [TOPICS.orders]);
    const notify = countDeadLetters(this.metrics, 'notification', (records) => each(records, (value) => notifier.handle(value)));
    this.stop = keepConsuming(bus, 'notification', [TOPICS.orders], notify);
  }

  async onApplicationShutdown() {
    await this.stop();
  }
}

@Module({ imports: [CoreModule.forService('svc_notification')], providers: [Consumer] })
class NotificationModule {}

export const createNotification = () => createApp(NotificationModule);
