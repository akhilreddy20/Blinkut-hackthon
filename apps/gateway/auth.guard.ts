import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { verifyUserToken } from '../../libs/common/auth';

export type AuthedRequest = Request & { userId: string };

@Injectable()
export class AuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    const userId = scheme === 'Bearer' && token ? verifyUserToken(token) : null;
    if (!userId) throw new UnauthorizedException();
    req.userId = userId;
    return true;
  }
}
