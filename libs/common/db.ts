import { Pool } from 'pg';
import { env, envInt } from './config';

export const DB = Symbol('DB');

/** Each service logs in as its own role, which can only reach its own schema. */
export function createPool(role: string): Pool {
  return new Pool({
    host: env('PGHOST', '127.0.0.1'),
    port: envInt('PGPORT', 55432),
    database: env('PGDATABASE', 'blinkut'),
    user: role,
    password: env('DB_SERVICE_PASSWORD'),
    max: envInt('DB_POOL_MAX', 10),
    connectionTimeoutMillis: envInt('DB_CONNECT_TIMEOUT_MS', 4000),
    statement_timeout: 3000,
  });
}
