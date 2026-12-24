import { LoggerService } from '@nestjs/common';
import pino from 'pino';
import { correlationId } from './context';

export const log = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: process.env.SERVICE_NAME },
  // Level names, not numbers, so log queries can read them.
  formatters: { level: (level) => ({ level }) },
  timestamp: pino.stdTimeFunctions.isoTime,
  mixin: () => (correlationId() ? { correlation_id: correlationId() } : {}),
});

/** Routes Nest's own messages through pino so every line is JSON. */
export const nestLogger: LoggerService = {
  log: (message, context?: string) => log.debug({ context }, String(message)),
  warn: (message, context?: string) => log.warn({ context }, String(message)),
  error: (message, stack?: string, context?: string) => log.error({ context, stack }, String(message)),
};
