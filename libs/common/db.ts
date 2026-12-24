import { Client, Pool } from 'pg';
import { env, envInt } from './config';

export const DB = Symbol('DB');

const names = new Map<string, string>();

/**
 * Prepares every statement that has parameters, once per connection. Ours are short and few, and
 * Postgres was spending as long planning them as running them.
 */
class PreparingClient extends Client {
  override query(...args: any[]): any {
    const [text, values, ...rest] = args;
    if (typeof text !== 'string' || !Array.isArray(values)) return (super.query as any)(...args);
    let name = names.get(text);
    if (!name) names.set(text, (name = `s${names.size}`));
    return (super.query as any)({ name, text, values }, ...rest);
  }
}

/** Each service logs in as its own role, which can only reach its own schema. */
export function createPool(role: string): Pool {
  return new Pool({
    Client: PreparingClient,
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
