import type { Pool } from 'pg';
import { runWithCorrelation } from '../../libs/common/context';
import { Poison } from '../../libs/common/dead-letter';
import { log } from '../../libs/common/logger';

const MESSAGES: Record<string, string> = {
  'order.confirmed': 'your order is confirmed',
  'order.cancelled': 'your order was cancelled',
  'order.refunded': 'your payment was refunded',
};

export class Notifier {
  constructor(private readonly db: Pool) {}

  /**
   * Returns true if this event led to a notification, false for repeats and silent types.
   * Throws Poison for a message that is not an event.
   */
  async handle(value: string): Promise<boolean> {
    let event: { event_id?: string; type?: string; correlation_id?: string; payload?: { order_id?: string; user_id?: string } };
    try {
      event = JSON.parse(value);
    } catch (err) {
      throw new Poison((err as Error).message);
    }
    if (typeof event?.type !== 'string') throw new Poison('not an event: no type');
    const message = MESSAGES[event.type];
    if (!message) return false;
    if (!event.event_id) throw new Poison('an order event without an event_id');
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
