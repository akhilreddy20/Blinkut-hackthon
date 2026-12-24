import {
  ArgumentsHost, Body, Catch, ConflictException, Controller, ExceptionFilter, GoneException, Headers, HttpCode,
  NotFoundException, Param, Post, UseFilters,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Response } from 'express';
import { z } from 'zod';
import { log } from '../../libs/common/logger';
import { parse } from '../../libs/common/validate';
import { EvalSetupRequest, ReserveRequest } from '../../libs/contracts';
import { InventoryService } from './inventory.service';

/** A database too busy to answer sheds load with 429 instead of failing with 500. */
@Catch()
class OverloadFilter extends BaseExceptionFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const e = err as { code?: string; message?: string };
    if (e.code === '57014' || e.message?.includes('timeout exceeded when trying to connect')) {
      log.warn({ err: e.message }, 'shedding: database busy');
      host.switchToHttp().getResponse<Response>().status(429).setHeader('retry-after', '1').json({ error: 'busy' });
      return;
    }
    super.catch(err, host);
  }
}

const Uuid = z.uuid();
const OrderRef = z.object({ order_id: z.uuid() });
const Reset = EvalSetupRequest.omit({ users: true });

@Controller('internal')
@UseFilters(OverloadFilter)
export class InventoryController {
  constructor(private readonly inventory: InventoryService) {}

  @Post('reservations')
  @HttpCode(200)
  async reserve(@Body() body: unknown, @Headers('x-user-id') userId: string) {
    const { store_id, product_id, qty } = parse(ReserveRequest, body);
    const id = await this.inventory.reserve(parse(Uuid, userId), { storeId: store_id, productId: product_id }, qty);
    if (!id) throw new ConflictException({ error: 'sold_out' });
    // Ties a later checkout, which carries only the reservation id, back to this request.
    log.info({ reservation_id: id, store_id, product_id, qty }, 'stock reserved');
    return { reservation_id: id };
  }

  @Post('reservations/:id/paying')
  @HttpCode(200)
  async paying(@Param('id') id: string, @Body() body: unknown, @Headers('x-user-id') userId: string) {
    const r = await this.inventory.markPaying(parse(Uuid, id), parse(Uuid, userId), parse(OrderRef, body).order_id);
    if (r.result === 'not_found') throw new NotFoundException({ error: 'not_found' });
    if (r.result === 'conflict') throw new ConflictException({ error: 'reservation_has_order' });
    const item = { qty: r.qty, store_id: r.storeId, product_id: r.productId };
    if (r.result === 'released') throw new GoneException({ error: 'reservation_released', ...item });
    return item;
  }

  @Post('reservations/:id/confirm')
  @HttpCode(200)
  async confirm(@Param('id') id: string, @Body() body: unknown) {
    const r = await this.inventory.confirm(parse(Uuid, id), parse(OrderRef, body).order_id);
    if (r.result === 'not_found') throw new NotFoundException({ error: 'not_found' });
    if (r.result !== 'confirmed') throw new ConflictException({ error: r.result });
    return { reservation_id: r.reservationId };
  }

  @Post('reservations/:id/release')
  @HttpCode(200)
  async release(@Param('id') id: string, @Body() body: unknown) {
    return { released: await this.inventory.releaseForOrder(parse(Uuid, id), parse(OrderRef, body).order_id) };
  }

  /** Reached only through the gateway's eval setup, which checks the env flag. */
  @Post('reset')
  @HttpCode(200)
  reset(@Body() body: unknown) {
    const { store_id, product_id, stock } = parse(Reset, body);
    return this.inventory.reset({ storeId: store_id, productId: product_id }, stock);
  }
}
