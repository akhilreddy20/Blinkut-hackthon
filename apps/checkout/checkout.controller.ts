import {
  BadRequestException, Body, ConflictException, Controller, Get, Headers, HttpCode, NotFoundException, Param, Post, Req,
  UnauthorizedException, UnprocessableEntityException,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { env } from '../../libs/common/config';
import { log } from '../../libs/common/logger';
import { verifyWebhook } from '../../libs/common/signature';
import { parse } from '../../libs/common/validate';
import { CheckoutRequest, IdempotencyKey, PaymentWebhook, SIGNATURE_HEADER } from '../../libs/contracts';
import { CheckoutService, Order } from './checkout.service';

const Uuid = z.uuid();

const view = (o: Order) => ({
  id: o.id,
  status: o.status,
  reservation_id: o.reservation_id,
  ...(o.amount_paise !== null ? { amount_paise: Number(o.amount_paise) } : {}),
  ...(o.cancel_reason && o.status === 'CANCELLED' ? { cancel_reason: o.cancel_reason } : {}),
  ...(o.refund_status ? { refund_status: o.refund_status } : {}),
});

@Controller('internal')
export class CheckoutController {
  constructor(private readonly service: CheckoutService) {}

  @Post('checkout')
  async checkout(
    @Body() body: unknown,
    @Headers('x-user-id') userId: string,
    @Headers('idempotency-key') key: string,
  ) {
    const { reservation_id } = parse(CheckoutRequest, body);
    const r = await this.service.checkout(parse(Uuid, userId), parse(IdempotencyKey, key), reservation_id);
    if (r.result === 'order') return view(r.order);
    if (r.result === 'key_reused') throw new UnprocessableEntityException({ error: 'idempotency_key_reused' });
    if (r.result === 'reservation_taken') throw new ConflictException({ error: 'reservation_has_order' });
    throw new NotFoundException({ error: 'reservation_not_found' });
  }

  @Get('orders/:id')
  async order(@Param('id') id: string, @Headers('x-user-id') userId: string) {
    const order = await this.service.get(parse(Uuid, id), parse(Uuid, userId));
    if (!order) throw new NotFoundException({ error: 'not_found' });
    return view(order);
  }

  @Post('payments/webhook')
  @HttpCode(200)
  async webhook(@Req() req: Request) {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const signature = req.headers[SIGNATURE_HEADER] as string | undefined;
    if (!verifyWebhook(env('WEBHOOK_SECRET'), signature, raw)) throw new UnauthorizedException({ error: 'bad_signature' });
    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new BadRequestException({ error: 'invalid_json' });
    }
    const event = parse(PaymentWebhook, json);
    const stored = await this.service.receive(event, raw);
    log.info({ order_id: event.order_id, event_id: event.event_id, type: event.type, duplicate: !stored }, 'webhook received');
    // Apply straight away; the worker retries anything this misses.
    if (stored) setImmediate(() => void this.service.applyStored(event.event_id, raw));
    return { received: true, duplicate: !stored };
  }
}
