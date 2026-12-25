import { createBus } from '../../libs/common/bus';
import { createPool } from '../../libs/common/db';
import { log } from '../../libs/common/logger';
import { TOPICS } from '../../libs/contracts';
import { ReadModel } from './read-model';

/** Empties the read model and fills it again from the compacted stock topic. */
export async function rebuild(): Promise<number> {
  const db = createPool('svc_catalog');
  const bus = createBus();
  try {
    const model = new ReadModel(db);
    await model.clear();
    return await bus.replay(TOPICS.stock, async (value, key) => {
      // A bad message is already in the dead-letter queue; the rebuild carries on without it.
      for (const { reason } of await model.applyMany([{ value, key }])) log.warn({ reason, key }, 'skipped a bad message');
    });
  } finally {
    await bus.close();
    await db.end();
  }
}

if (require.main === module) {
  rebuild()
    .then((events) => log.info({ events }, 'read model rebuilt'))
    .catch((err) => {
      log.fatal({ err }, 'rebuild failed');
      process.exit(1);
    });
}
