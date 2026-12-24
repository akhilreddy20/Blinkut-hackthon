import type { Pool } from 'pg';
import type { Bus } from './bus';

const BATCH = 500;
const LOCKS = { inventory: 727101, checkout: 727102 } as const;

/**
 * Publishes an outbox in id order. One relay per outbox is active at a time, and rows are
 * marked only after the broker acknowledges them, so a crash repeats events but loses none.
 */
export class OutboxRelay {
  constructor(
    private readonly db: Pool,
    private readonly bus: Bus,
    private readonly schema: keyof typeof LOCKS,
    /** Test hook: the gap where a crash leaves published rows unmarked. */
    private readonly afterPublish: () => void = () => {},
  ) {}

  async runOnce(limit = BATCH): Promise<number> {
    const tx = await this.db.connect();
    let broken: Error | undefined;
    try {
      await tx.query('BEGIN');
      // Held until commit; released by Postgres if this process dies.
      const lock = await tx.query('SELECT pg_try_advisory_xact_lock($1) AS locked', [LOCKS[this.schema]]);
      let sent = 0;
      if (lock.rows[0].locked) {
        const { rows } = await tx.query(
          `SELECT id, topic, key, envelope FROM ${this.schema}.outbox WHERE published_at IS NULL ORDER BY id LIMIT $1`,
          [limit],
        );
        if (rows.length) {
          await this.bus.publish(rows.map((r) => ({ topic: r.topic, key: r.key, value: JSON.stringify(r.envelope) })));
          this.afterPublish();
          await tx.query(`UPDATE ${this.schema}.outbox SET published_at = now() WHERE id = ANY($1)`, [rows.map((r) => r.id)]);
          sent = rows.length;
        }
      }
      await tx.query('COMMIT');
      return sent;
    } catch (err) {
      await tx.query('ROLLBACK').catch((e: Error) => (broken = e));
      throw err;
    } finally {
      tx.release(broken);
    }
  }

  async drain(): Promise<number> {
    let total = 0;
    let sent: number;
    // Only a full batch means more is waiting; anything newer goes out on the next tick.
    do total += sent = await this.runOnce();
    while (sent === BATCH);
    return total;
  }
}
