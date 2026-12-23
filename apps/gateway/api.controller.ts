import { Body, Controller, Get, Headers, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { parse } from '../../libs/common/validate';
import { CheckoutRequest, Id, IdempotencyKey, ReserveRequest, SIGNATURE_HEADER } from '../../libs/contracts';
import { AuthedRequest, AuthGuard } from './auth.guard';
import { forward } from './proxy';

@Controller('api')
export class ApiController {
  @Get('stores/:storeId/products')
  products(@Param('storeId') storeId: string, @Res() res: Response) {
    const id = parse(Id, storeId);
    return forward(res, { upstream: 'catalog', method: 'GET', path: `/internal/stores/${id}/products` });
  }

  @Post('cart/reserve')
  @UseGuards(AuthGuard)
  reserve(@Body() body: unknown, @Req() req: AuthedRequest, @Res() res: Response) {
    return forward(res, {
      upstream: 'inventory',
      method: 'POST',
      path: '/internal/reservations',
      headers: { 'x-user-id': req.userId },
      body: JSON.stringify(parse(ReserveRequest, body)),
      onFailure: 429,
    });
  }

  @Post('checkout')
  @UseGuards(AuthGuard)
  checkout(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @Req() req: AuthedRequest,
    @Res() res: Response,
  ) {
    return forward(res, {
      upstream: 'checkout',
      method: 'POST',
      path: '/internal/checkout',
      headers: { 'x-user-id': req.userId, 'idempotency-key': parse(IdempotencyKey, key) },
      body: JSON.stringify(parse(CheckoutRequest, body)),
    });
  }

  @Get('orders/:id')
  @UseGuards(AuthGuard)
  order(@Param('id') id: string, @Req() req: AuthedRequest, @Res() res: Response) {
    return forward(res, {
      upstream: 'checkout',
      method: 'GET',
      path: `/internal/orders/${parse(Id, id)}`,
      headers: { 'x-user-id': req.userId },
    });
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
