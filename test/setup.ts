import { Client } from 'pg';
import { adminConfig, migrate } from '../apps/migrate/migrate';

// Tests have their own database and Redis database, so a running stack (and its sweeper) cannot interfere.
process.env.PGDATABASE = 'blinkut_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379/1';
process.env.SWEEP_INTERVAL_MS = '0';
// Topics of their own, so test events never reach a running stack.
process.env.TOPIC_PREFIX = 'test.';
process.env.WORKER_INTERVAL_MS = '0';
process.env.WEBHOOK_SECRET ??= 'whsec_aiopen_r2_test';

export async function prepareDatabase(): Promise<void> {
  const admin = new Client(adminConfig('postgres'));
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE blinkut_test');
  } catch (err) {
    // Already there, or another test file created it at the same moment.
    if (!['42P04', '23505'].includes((err as { code: string }).code)) throw err;
  } finally {
    await admin.end();
  }
  await migrate();
}
