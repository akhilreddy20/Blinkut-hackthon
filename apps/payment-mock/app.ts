import { Module } from '@nestjs/common';
import { CoreModule, createApp } from '../../libs/common/http';

@Module({ imports: [CoreModule.forService('svc_payments')], controllers: [] })
class PaymentMockModule {}

export const createPaymentMock = () => createApp(PaymentMockModule);
