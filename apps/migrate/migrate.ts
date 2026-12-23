import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Client } from 'pg';
import { env, envInt } from '../../libs/common/config';
import { log } from '../../libs/common/logger';

export const SERVICE_ROLES = [
  'svc_gateway',
  'svc_inventory',
  'svc_checkout',
  'svc_catalog',
  'svc_payments',
  'svc_notification',
];

export const adminConfig = (database = env('PGDATABASE', 'blinkut')) => ({
  host: env('PGHOST', '127.0.0.1'),
  port: envInt('PGPORT', 55432),
  database,
  user: env('PGADMIN_USER', 'postgres'),
  password: env('PGADMIN_PASSWORD'),
});

export async function migrate(directory = path.resolve('db/migrations')): Promise<string[]> {
  const client = new Client(adminConfig());
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    const password = client.escapeLiteral(env('DB_SERVICE_PASSWORD'));
    for (const role of SERVICE_ROLES) {
      const { rowCount } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      await client.query(`${rowCount ? 'ALTER' : 'CREATE'} ROLE ${role} LOGIN PASSWORD ${password}`);
    }
    await client.query(
      'CREATE TABLE IF NOT EXISTS public.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    for (const name of (await readdir(directory)).filter((f) => f.endsWith('.sql')).sort()) {
      const done = await client.query('SELECT 1 FROM public.schema_migrations WHERE name = $1', [name]);
      if (done.rowCount) continue;
      await client.query('BEGIN');
      try {
        await client.query(await readFile(path.join(directory, name), 'utf8'));
        await client.query('INSERT INTO public.schema_migrations (name) VALUES ($1)', [name]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
      applied.push(name);
      log.info({ name }, 'migration applied');
    }
    return applied;
  } finally {
    await client.end();
  }
}
