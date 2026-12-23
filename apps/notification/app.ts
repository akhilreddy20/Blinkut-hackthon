import { Inject, Injectable, Module, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import type { Pool } from 'pg';
import { createBus, keepConsuming } from '../../libs/common/bus';
import { envInt } from '../../libs/common/config';
import { DB } from '../../libs/common/db';
import { CoreModule, createApp } from '../../libs/common/http';
import { TOPICS } from '../../libs/contracts';
import { Notifier } from './notifier';

@Injectable()
class Consumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private stop: () => Promise<void> = async () => {};

  constructor(@Inject(DB) private readonly db: Pool) {}

  onApplicationBootstrap() {
    if (!envInt('WORKER_INTERVAL_MS', 500)) return;
    const notifier = new Notifier(this.db);
    this.stop = keepConsuming(createBus(), 'notification', [TOPICS.orders], async (value) => {
      await notifier.handle(value);
    });
  }

  async onApplicationShutdown() {
    await this.stop();
  }
}

@Module({ imports: [CoreModule.forService('svc_notification')], providers: [Consumer] })
class NotificationModule {}

export const createNotification = () => createApp(NotificationModule);
