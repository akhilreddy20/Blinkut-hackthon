import type { Bus, Group } from '../../libs/common/bus';
import { log } from '../../libs/common/logger';
import { DeadLetter, TOPICS } from '../../libs/contracts';

/** The offsets of this group mark what has already been replayed. */
const REPLAYER = 'dead-letter-replay';

/** What each group does with one message: the same code its consumer runs. */
export type Handlers = Record<Group, (value: string) => Promise<unknown>>;

/** Letters that have not been replayed yet. Reading them changes nothing. */
export async function pending(bus: Bus): Promise<DeadLetter[]> {
  const letters: DeadLetter[] = [];
  await bus.drain(
    TOPICS.deadLetters,
    REPLAYER,
    async (value) => {
      letters.push(DeadLetter.parse(JSON.parse(value)));
    },
    false,
  );
  return letters;
}

/**
 * Hands each waiting letter back to the consumer that refused it, not to its original topic: an old
 * stock event published again into the compacted topic would displace the newer state behind it.
 * One that fails again, for any reason, goes to the back of the queue with its new error.
 */
export async function replay(bus: Bus, handlers: Handlers): Promise<{ applied: number; failed: number }> {
  const result = { applied: 0, failed: 0 };
  await bus.drain(
    TOPICS.deadLetters,
    REPLAYER,
    async (value) => {
      const letter = DeadLetter.parse(JSON.parse(value));
      try {
        await handlers[letter.group](letter.value);
        result.applied += 1;
      } catch (err) {
        const again: DeadLetter = {
          ...letter,
          error: (err as Error).message.slice(0, 500),
          attempts: letter.attempts + 1,
          failed_at: new Date().toISOString(),
        };
        await bus.publish([{ topic: TOPICS.deadLetters, key: letter.key, value: JSON.stringify(again) }]);
        log.warn({ group: letter.group, key: letter.key, reason: again.error }, 'still cannot be processed');
        result.failed += 1;
      }
    },
    true,
  );
  return result;
}
