import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export const CORRELATION_HEADER = 'x-correlation-id';
const storage = new AsyncLocalStorage<{ correlationId: string }>();

export const correlationId = (): string | undefined => storage.getStore()?.correlationId;

/** Accept a caller's id only if it is safe to put in logs and headers. */
export const sanitiseCorrelationId = (value: unknown): string =>
  typeof value === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(value) ? value : randomUUID();

export const runWithCorrelation = <T>(id: string, fn: () => T): T => storage.run({ correlationId: id }, fn);
