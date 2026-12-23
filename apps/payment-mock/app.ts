import {
  BadRequestException, Body, ConflictException, Controller, Get, Headers, HttpCode, Inject, Injectable, Module,
  OnApplicationBootstrap, OnApplicationShutdown, Post, Query, UnprocessableEntityException,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { z } from 'zod';
import { env, envInt } from '../../libs/common/config';
import { correlationId } from '../../libs/common/context';
import { DB } from '../../libs/common/db';
import { CoreModule, createApp } from '../../libs/common/http';
import { parse } from '../../libs/common/validate';
import { startWorker } from '../../libs/common/worker';
import { IdempotencyKey } from '../../libs/contracts';
import { Provider } from './provider';

const Charge = z.object({ order_id: z.uuid(), amount_paise: z.number().int().nonnegative() });
const Refund = z.object({ payment_id: z.string().min(1).max(100) });

@Controller()
class PaymentsController {
  constructor(private readonly provider: Provider) {}

  @Post('payments')
  @HttpCode(200)
  async charge(@Body() body: unknown, @Headers('idempotency-key') key: string) {
    const { order_id, amount_paise } = parse(Charge, body);
    const payment = await this.provider.charge(parse(IdempotencyKey, key), order_id, amount_paise, correlationId() ?? '');
    if (!payment) throw new UnprocessableEntityException({ error: 'idempotency_key_reused' });
    return payment;
  }

  @Get('payments')
  async find(@Query('order_id') orderId: string) {
    if (!z.uuid().safeParse(orderId).success) throw new BadRequestException();
    return { payments: await this.provider.find(orderId) };
  }

  @Post('refunds')
  @HttpCode(200)
  async refund(@Body() body: unknown, @Headers('idempotency-key') key: string) {
    const { payment_id } = parse(Refund, body);
    if (!(await this.provider.refund(parse(IdempotencyKey, key), payment_id))) {
      throw new ConflictException({ error: 'not_refundable' });
    }
    return { refunded: true };
  }
}

@Injectable()
class Workers implements OnApplicationBootstrap, OnApplicationShutdown {
  private stops: (() => Promise<void>)[] = [];

  constructor(@Inject(Provider) private readonly provider: Provider) {}

  onApplicationBootstrap() {
    const interval = envInt('WORKER_INTERVAL_MS', 100);
    this.stops = [
      startWorker('settle', interval, () => this.provider.settleDue()),
      startWorker('deliver', interval, () => this.provider.deliverDue()),
    ];
  }

  async onApplicationShutdown() {
    await Promise.all(this.stops.map((stop) => stop()));
  }
}

@Module({
  imports: [CoreModule.forService('svc_payments')],
  controllers: [PaymentsController],
  providers: [{ provide: Provider, inject: [DB], useFactory: (db: Pool) => new Provider(db) }, Workers],
})
class PaymentMockModule {}

export function createPaymentMock() {
  env('WEBHOOK_SECRET');
  return createApp(PaymentMockModule);
}
