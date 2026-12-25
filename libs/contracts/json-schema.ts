import { z } from 'zod';
import { DeadLetter, envelopeSchema, EVENT_PAYLOADS, EventType } from './events';
import { PaymentWebhook } from './webhook';

const render = (title: string, schema: z.ZodType) => JSON.stringify({ title, ...z.toJSONSchema(schema) }, null, 2) + '\n';

/** File path to contents. The zod definitions are the source; a test keeps the files in step. */
export function renderSchemas(): Record<string, string> {
  const files: Record<string, string> = { 'docs/webhook.schema.json': render('payment webhook', PaymentWebhook) };
  for (const type of Object.keys(EVENT_PAYLOADS) as EventType[]) {
    files[`docs/events/${type}.schema.json`] = render(type, envelopeSchema(type));
  }
  files['docs/events/dead-letter.schema.json'] = render('dead letter', DeadLetter);
  return files;
}
