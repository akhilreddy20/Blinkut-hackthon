/**
 * npm run dlq list     what is waiting
 * npm run dlq replay   try each again, after fixing whatever refused it
 * npm run dlq poison   publish one broken order event, to watch it arrive
 */
import { createBus } from '../../libs/common/bus';
import { createPool } from '../../libs/common/db';
import { TOPICS } from '../../libs/contracts';
import { ReadModel } from '../catalog/read-model';
import { Notifier } from '../notification/notifier';
import { pending, replay } from './dead-letters';

async function run(command: string | undefined): Promise<void> {
  const bus = createBus();
  const catalog = createPool('svc_catalog');
  const notification = createPool('svc_notification');
  try {
    if (command === 'list') {
      const letters = await pending(bus);
      for (const letter of letters) console.log(JSON.stringify(letter));
      console.log(`${letters.length} waiting`);
    } else if (command === 'replay') {
      const model = new ReadModel(catalog);
      const notifier = new Notifier(notification);
      const { applied, failed } = await replay(bus, {
        'catalog-readmodel': (value) => model.apply(value),
        notification: (value) => notifier.handle(value),
      });
      console.log(`${applied} applied, ${failed} still failing`);
    } else if (command === 'poison') {
      const value = JSON.stringify({ event_id: 'not-a-uuid', type: 'order.confirmed', correlation_id: 'dlq-demo', payload: {} });
      await bus.publish([{ topic: TOPICS.orders, key: 'dlq:demo', value }]);
      console.log('published; the notification consumer will set it aside');
    } else {
      console.error('usage: npm run dlq list | replay | poison');
      process.exitCode = 1;
    }
  } finally {
    await bus.close();
    await Promise.all([catalog.end(), notification.end()]);
  }
}

run(process.argv[2]).catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
