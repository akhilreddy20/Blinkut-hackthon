import { Controller, Get, Inject, Module, DynamicModule, ServiceUnavailableException, Type, Optional } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';
import { CORRELATION_HEADER, runWithCorrelation, sanitiseCorrelationId } from './context';
import { createPool, DB } from './db';
import { log, nestLogger } from './logger';

@Controller()
export class HealthController {
  constructor(@Optional() @Inject(DB) private readonly db?: Pool) {}

  @Get('healthz')
  health() {
    return { status: 'ok' };
  }

  @Get('readyz')
  async ready() {
    try {
      await this.db?.query('SELECT 1');
      return { status: 'ready' };
    } catch (err) {
      log.warn({ err }, 'readiness check failed');
      throw new ServiceUnavailableException();
    }
  }
}

@Module({})
export class CoreModule {
  /** Health endpoints plus, when a role is given, a database pool closed on shutdown. */
  static forService(role?: string): DynamicModule {
    const providers = role
      ? [
          {
            provide: DB,
            useFactory: () => {
              const pool = createPool(role);
              pool.on('error', (err) => log.error({ err }, 'idle database client failed'));
              return pool;
            },
          },
          {
            provide: 'DB_SHUTDOWN',
            inject: [DB],
            useFactory: (pool: Pool) => ({ onApplicationShutdown: () => pool.end() }),
          },
        ]
      : [];
    return { global: true, module: CoreModule, controllers: [HealthController], providers, exports: role ? [DB] : [] };
  }
}

export function requestContext(req: Request, res: Response, next: NextFunction) {
  const id = sanitiseCorrelationId(req.headers[CORRELATION_HEADER]);
  req.headers[CORRELATION_HEADER] = id;
  res.setHeader(CORRELATION_HEADER, id);
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    if (req.path === '/healthz' || req.path === '/readyz') return;
    const duration_ms = Number(process.hrtime.bigint() - started) / 1e6;
    runWithCorrelation(id, () =>
      log.info({ method: req.method, path: req.path, status: res.statusCode, duration_ms }, 'request'),
    );
  });
  runWithCorrelation(id, next);
}

export async function createApp(
  module: Type | DynamicModule,
  configure?: (app: NestExpressApplication) => void,
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(module, { logger: nestLogger, abortOnError: false });
  app.disable('x-powered-by');
  app.use(requestContext);
  configure?.(app);
  app.enableShutdownHooks();
  return app;
}

export async function listen(app: NestExpressApplication, port: number): Promise<void> {
  await app.listen(port, '0.0.0.0');
  log.info({ port }, 'service listening');
}
