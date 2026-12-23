import { HttpException } from '@nestjs/common';

export const notImplemented = (phase: number): never => {
  throw new HttpException({ error: 'not_implemented', phase }, 501);
};
