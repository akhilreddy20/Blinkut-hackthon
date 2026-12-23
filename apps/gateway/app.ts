import { Module } from '@nestjs/common';
import express from 'express';
import { env } from '../../libs/common/config';
import { CoreModule, createApp } from '../../libs/common/http';
import { ApiController } from './api.controller';
import { EvalController } from './eval.controller';

@Module({ imports: [CoreModule.forService('svc_gateway')], controllers: [ApiController, EvalController] })
class GatewayModule {}

export function createGateway() {
  env('AUTH_SECRET');
  return createApp(GatewayModule, (app) => {
    // Registered before the JSON parser so the webhook keeps its exact bytes.
    app.use('/api/payments/webhook', express.raw({ type: () => true, limit: '64kb' }));
  });
}
