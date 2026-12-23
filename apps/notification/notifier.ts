import type { Pool } from 'pg';
import { runWithCorrelation } from '../../libs/common/context';
import { log } from '../../libs/common/logger';

const MESSAGES: Record<string, string> = {
  'order.confirmed': 'your order is confirmed',
  'order.cancelled': 'your order was cancelled',
  'order.refunded': 'your payment was refunded',
};

export class Notifier {
  constructor(private readonly db: Pool) {}

  /** Returns true if this event led to a notification, false for repeats and silent types. */
  async handle(value: string): Promise<boolean> {
    let event: { event_id?: string; type?: string; correlation_id?: string; payload?: { order_id?: string; user_id?: string } };
    try {
      event = JSON.parse(value);
    } catch {
      log.error({ value: value.slice(0, 500) }, 'skipping malformed event');
      return false;
    }
    const message = MESSAGES[event.type ?? ''];
    if (!message || !event.event_id) return false;
    // The inbox row is what makes redelivery harmless.
    const { rowCount } = await this.db.query('INSERT INTO notification.inbox (event_id) VALUES ($1) ON CONFLICT DO NOTHING', [
      event.event_id,
    ]);
    if (!rowCount) return false;
    runWithCorrelation(event.correlation_id ?? event.event_id, () =>
      log.info({ order_id: event.payload?.order_id, user_id: event.payload?.user_id, message }, 'notification sent'),
    );
    return true;
  }
}
