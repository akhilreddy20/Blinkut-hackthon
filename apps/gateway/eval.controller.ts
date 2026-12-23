import { Body, CanActivate, Controller, HttpCode, Inject, Injectable, NotFoundException, Post, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { signUserToken } from '../../libs/common/auth';
import { env } from '../../libs/common/config';
import { CORRELATION_HEADER, correlationId } from '../../libs/common/context';
import { DB } from '../../libs/common/db';
import { parse } from '../../libs/common/validate';
import { EvalSetupRequest } from '../../libs/contracts';

@Injectable()
class EvalEnabledGuard implements CanActivate {
  canActivate(): boolean {
    if (process.env.EVAL_ENABLED !== 'true') throw new NotFoundException();
    return true;
  }
}

@Controller('api/eval')
export class EvalController {
  constructor(@Inject(DB) private readonly db: Pool) {}

  /** Safe to repeat. Queue state (Phase 5), price (Phase 3) and read model (Phase 4) will reset here too. */
  @Post('setup')
  @HttpCode(200)
  @UseGuards(EvalEnabledGuard)
  async setup(@Body() body: unknown) {
    const { users, ...item } = parse(EvalSetupRequest, body);
    const reset = await fetch(env('INVENTORY_URL', 'http://127.0.0.1:3002') + '/internal/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CORRELATION_HEADER]: correlationId() ?? '' },
      body: JSON.stringify(item),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
    if (!reset?.ok) throw new ServiceUnavailableException({ error: 'stock_reset_failed' });
    const ids = Array.from({ length: users }, () => randomUUID());
    await this.db.query('INSERT INTO identity.users (id) SELECT unnest($1::uuid[])', [ids]);
    return { users: ids.map((id) => ({ id, token: signUserToken(id) })) };
  }
}
