import { Body, CanActivate, Controller, HttpCode, Inject, Injectable, NotFoundException, Post, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { signUserToken } from '../../libs/common/auth';
import { env } from '../../libs/common/config';
import { CORRELATION_HEADER, correlationId } from '../../libs/common/context';
import { DB } from '../../libs/common/db';
import { parse } from '../../libs/common/validate';
import { EvalSetupRequest } from '../../libs/contracts';
import { Admission } from './admission';

@Injectable()
class EvalEnabledGuard implements CanActivate {
  canActivate(): boolean {
    if (process.env.EVAL_ENABLED !== 'true') throw new NotFoundException();
    return true;
  }
}

async function internal(service: string, body: object, failure: string): Promise<{ version?: number }> {
  const res = await fetch(`${service}/internal/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [CORRELATION_HEADER]: correlationId() ?? '' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  if (!res?.ok) throw new ServiceUnavailableException({ error: failure });
  return (await res.json()) as { version?: number };
}

@Controller('api/eval')
export class EvalController {
  constructor(
    @Inject(DB) private readonly db: Pool,
    private readonly admission: Admission,
  ) {}

  /** Safe to repeat. The seeded product becomes a flash product with an empty waiting room. */
  @Post('setup')
  @HttpCode(200)
  @UseGuards(EvalEnabledGuard)
  async setup(@Body() body: unknown) {
    const { users, ...item } = parse(EvalSetupRequest, body);
    const stock = await internal(env('INVENTORY_URL', 'http://127.0.0.1:3002'), item, 'stock_reset_failed');
    await internal(
      env('CATALOG_URL', 'http://127.0.0.1:3001'),
      { store_id: item.store_id, product_id: item.product_id, available: item.stock, version: stock.version },
      'read_model_reset_failed',
    );
    await this.admission.openRoom(item.store_id, item.product_id).catch(() => {
      throw new ServiceUnavailableException({ error: 'queue_reset_failed' });
    });
    const ids = Array.from({ length: users }, () => randomUUID());
    await this.db.query('INSERT INTO identity.users (id) SELECT unnest($1::uuid[])', [ids]);
    return { users: ids.map((id) => ({ id, token: signUserToken(id) })) };
  }
}
