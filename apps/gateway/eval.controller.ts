import { Body, CanActivate, Controller, HttpCode, Inject, Injectable, NotFoundException, Post, UseGuards } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { signUserToken } from '../../libs/common/auth';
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

  /** Phase 1 creates the users and tokens. Stock reset and seeding arrive with Inventory in Phase 2. */
  @Post('setup')
  @HttpCode(200)
  @UseGuards(EvalEnabledGuard)
  async setup(@Body() body: unknown) {
    const { users } = parse(EvalSetupRequest, body);
    const ids = Array.from({ length: users }, () => randomUUID());
    await this.db.query('INSERT INTO identity.users (id) SELECT unnest($1::uuid[])', [ids]);
    return { users: ids.map((id) => ({ id, token: signUserToken(id) })) };
  }
}
