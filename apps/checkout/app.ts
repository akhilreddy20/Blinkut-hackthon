import { Module, Controller, Get, Post } from '@nestjs/common';
import { CoreModule, createApp } from '../../libs/common/http';
import { notImplemented } from '../../libs/common/stub';

@Controller('internal')
class CheckoutController {
  @Post('checkout')
  checkout() {
    return notImplemented(3);
  }

  @Get('orders/:id')
  order() {
    return notImplemented(3);
  }

  @Post('payments/webhook')
  webhook() {
    return notImplemented(3);
  }
}

@Module({ imports: [CoreModule.forService('svc_checkout')], controllers: [CheckoutController] })
class CheckoutModule {}

export const createCheckout = () => createApp(CheckoutModule);
