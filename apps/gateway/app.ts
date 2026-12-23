import { Module } from '@nestjs/common';
import express from 'express';
import { env } from '../../libs/common/config';
import { CoreModule, createApp } from '../../libs/common/http';
import { createRedis } from '../../libs/common/redis';
import { Admission, REDIS } from './admission';
import { ApiController } from './api.controller';
import { EvalController } from './eval.controller';

@Module({
  imports: [CoreModule.forService('svc_gateway')],
  controllers: [ApiController, EvalController],
  providers: [{ provide: REDIS, useFactory: createRedis }, Admission],
})
class GatewayModule {}

export function createGateway() {
  env('AUTH_SECRET');
  return createApp(GatewayModule, (app) => {
    // Behind Caddy, the caller's address is the one Caddy adds to X-Forwarded-For.
    app.set('trust proxy', 1);
    // Registered before the JSON parser so the webhook keeps its exact bytes.
    app.use('/api/payments/webhook', express.raw({ type: () => true, limit: '64kb' }));
  });
}
