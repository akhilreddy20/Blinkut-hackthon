import { Body, ConflictException, Controller, Get, Headers, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { parse } from '../../libs/common/validate';
import { envInt } from '../../libs/common/config';
import { CheckoutRequest, Id, IdempotencyKey, ReserveRequest, SIGNATURE_HEADER } from '../../libs/contracts';
import { Admission } from './admission';
import { AuthedRequest, AuthGuard } from './auth.guard';
import { forward } from './proxy';

@Controller('api')
export class ApiController {
  constructor(private readonly admission: Admission) {}

  @Get('stores/:storeId/products')
  products(@Param('storeId') storeId: string, @Res() res: Response) {
    const id = parse(Id, storeId);
    return this.admission.bounded('products', envInt('MAX_IN_FLIGHT_READS', 1000), res, () =>
      forward(res, { upstream: 'catalog', method: 'GET', path: `/internal/stores/${id}/products` }),
    );
  }

  @Post('cart/reserve')
  @UseGuards(AuthGuard)
  async reserve(@Body() body: unknown, @Req() req: AuthedRequest, @Res() res: Response) {
    const request = parse(ReserveRequest, body);
    const { store_id, product_id } = request;
    // Order matters: cheapest refusals first, and sold out never queues.
    await this.admission.rateLimit('reserve', req.userId, req.ip ?? '', res);
    if (await this.admission.isSoldOut(store_id, product_id)) {
      this.admission.soldOut('reserve');
      throw new ConflictException({ error: 'sold_out' });
    }
    await this.admission.waitingRoom(store_id, product_id, req.userId, res);
    return this.admission.bounded('reserve', envInt('MAX_IN_FLIGHT_RESERVE', 1000), res, () =>
      forward(res, {
        upstream: 'inventory',
        method: 'POST',
        path: '/internal/reservations',
        headers: { 'x-user-id': req.userId },
        body: JSON.stringify(request),
        onFailure: 429,
      }),
    );
  }

  @Post('checkout')
  @UseGuards(AuthGuard)
  async checkout(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @Req() req: AuthedRequest,
    @Res() res: Response,
  ) {
    const idempotencyKey = parse(IdempotencyKey, key);
    const request = parse(CheckoutRequest, body);
    await this.admission.rateLimit('checkout', req.userId, req.ip ?? '', res);
    return this.admission.bounded('checkout', envInt('MAX_IN_FLIGHT_CHECKOUT', 500), res, () =>
      forward(res, {
        upstream: 'checkout',
        method: 'POST',
        path: '/internal/checkout',
        headers: { 'x-user-id': req.userId, 'idempotency-key': idempotencyKey },
        body: JSON.stringify(request),
      }),
    );
  }

  @Get('orders/:id')
  @UseGuards(AuthGuard)
  order(@Param('id') id: string, @Req() req: AuthedRequest, @Res() res: Response) {
    const orderId = parse(Id, id);
    return this.admission.bounded('orders', envInt('MAX_IN_FLIGHT_READS', 1000), res, () =>
      forward(res, {
        upstream: 'checkout',
        method: 'GET',
        path: `/internal/orders/${orderId}`,
        headers: { 'x-user-id': req.userId },
      }),
    );
  }

  /** No bearer token: the signature over the untouched bytes is checked by Checkout. */
  @Post('payments/webhook')
  webhook(@Req() req: Request, @Res() res: Response) {
    const signature = req.headers[SIGNATURE_HEADER];
    return forward(res, {
      upstream: 'checkout',
      method: 'POST',
      path: '/internal/payments/webhook',
      headers: {
        'content-type': 'application/octet-stream',
        ...(typeof signature === 'string' ? { [SIGNATURE_HEADER]: signature } : {}),
      },
      body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
    });
  }
}
