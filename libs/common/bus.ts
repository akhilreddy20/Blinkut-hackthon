import { randomUUID } from 'node:crypto';
import { Kafka, logLevel, Partitioners, Producer } from 'kafkajs';
import { DeadLetter, TOPICS } from '../contracts';
import { env, envInt } from './config';
import { log } from './logger';
import type { Metrics } from './metrics';

export interface OutboundRecord {
  topic: string;
  key: string;
  value: string;
}
export type Handler = (value: string, key: string) => Promise<void>;
export interface Received {
  value: string;
  key: string;
}
export interface Rejected {
  record: Received;
  reason: string;
}
/** Handles several records of one partition, in order, and returns those that can never be handled. */
export type BatchHandler = (records: Received[]) => Promise<Rejected[]>;

export type Group = DeadLetter['group'];

/** Everything the services need from the broker. Kafka client details stay in this file. */
export interface Bus {
  ensureTopics(): Promise<void>;
  /** Resolves only when every record is acknowledged. */
  publish(records: OutboundRecord[]): Promise<void>;
  /**
   * At-least-once: a handler that throws sees the same records again. Records it rejects go to the
   * dead-letter topic, and the group moves past them.
   */
  consume(groupId: Group | string, topics: string[], handler: BatchHandler): Promise<() => Promise<void>>;
  /**
   * Feeds the handler what has arrived on a topic since the group last committed. With commit, the
   * group moves past it; without, the same records are read again next time.
   */
  drain(topic: string, groupId: string, handler: Handler, commit: boolean): Promise<number>;
  /** Feeds a topic from the beginning up to where it ended when called. */
  replay(topic: string, handler: Handler): Promise<number>;
  deleteTopics(): Promise<void>;
  /** Messages the group has not yet processed, per topic. */
  lag(groupId: string, topics: string[]): Promise<{ topic: string; lag: number }[]>;
  close(): Promise<void>;
}

/** Changing the partition count later would break per-key ordering. */
const PARTITIONS = 6;
/** Records handed to a handler at once. A heartbeat goes out between chunks. */
const CHUNK = 500;

export function createBus(): Bus {
  const prefix = process.env.TOPIC_PREFIX ?? '';
  const name = (topic: string) => prefix + topic;
  const kafka = new Kafka({
    clientId: process.env.SERVICE_NAME ?? 'blinkut',
    brokers: env('KAFKA_BROKERS', '127.0.0.1:19092').split(','),
    logLevel: logLevel.NOTHING,
    connectionTimeout: 3000,
    requestTimeout: envInt('KAFKA_REQUEST_TIMEOUT_MS', 10_000),
    retry: { retries: 5, initialRetryTime: 200 },
  });
  let producer: Producer | undefined;
  let topicsReady = false;

  async function ensureTopics() {
    if (topicsReady) return;
    const admin = kafka.admin();
    await admin.connect();
    try {
      await admin.createTopics({
        waitForLeaders: true,
        topics: Object.values(TOPICS).map((topic) => ({
          topic: name(topic),
          numPartitions: PARTITIONS,
          replicationFactor: 1,
          // Compaction keeps the latest stock event for every key, so replay never expires.
          configEntries: topic === TOPICS.stock ? [{ name: 'cleanup.policy', value: 'compact' }] : [],
        })),
      });
      topicsReady = true;
    } finally {
      await admin.disconnect();
    }
  }

  async function publish(records: OutboundRecord[]) {
    await ensureTopics();
    try {
      if (!producer) {
        const next = kafka.producer({
          idempotent: true,
          maxInFlightRequests: 1,
          createPartitioner: Partitioners.DefaultPartitioner,
        });
        await next.connect();
        producer = next;
      }
      const byTopic = new Map<string, { key: string; value: string }[]>();
      for (const { topic, key, value } of records) {
        const list = byTopic.get(topic) ?? [];
        list.push({ key, value });
        byTopic.set(topic, list);
      }
      await producer.sendBatch({
        acks: -1,
        topicMessages: [...byTopic].map(([topic, messages]) => ({ topic: name(topic), messages })),
      });
    } catch (err) {
      // A fresh producer avoids being stuck on stale sequence numbers after a broker restart.
      await producer?.disconnect().catch(() => {});
      producer = undefined;
      topicsReady = false;
      throw err;
    }
  }

  async function setAside(group: string, topic: string, rejected: Rejected[]) {
    const failed_at = new Date().toISOString();
    await publish(
      rejected.map(({ record, reason }) => {
        const letter = { group: group as Group, topic, key: record.key, value: record.value, error: reason, attempts: 1, failed_at };
        return { topic: TOPICS.deadLetters, key: record.key, value: JSON.stringify(letter) };
      }),
    );
    log.error({ group, topic, count: rejected.length, reason: rejected[0].reason }, 'moved to the dead-letter queue');
  }

  /**
   * Reads from the group's last commit (or the start) up to where the topic ends now. Anything
   * written while this runs waits for the next call.
   */
  async function readToEnd(
    topic: string,
    group: string,
    handler: Handler,
    { commit, temporary }: { commit: boolean; temporary: boolean },
  ): Promise<number> {
    await ensureTopics();
    const admin = kafka.admin();
    await admin.connect();
    const groupId = prefix + group;
    const consumer = kafka.consumer({ groupId });
    let count = 0;
    try {
      const committed = temporary ? [] : ((await admin.fetchOffsets({ groupId, topics: [name(topic)] }))[0]?.partitions ?? []);
      const done = new Map(committed.map((p) => [p.partition, Number(p.offset)]));
      const ends = new Map(
        (await admin.fetchTopicOffsets(name(topic)))
          .filter((p) => Number(p.high) > Math.max(Number(p.low), done.get(p.partition) ?? -1))
          .map((p) => [p.partition, Number(p.high)]),
      );
      if (ends.size === 0) return 0;
      const limits = new Map(ends);
      await consumer.connect();
      await consumer.subscribe({ topics: [name(topic)], fromBeginning: true });
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('reading the topic timed out')), 120_000);
        consumer
          .run({
            autoCommit: false,
            eachBatchAutoResolve: false,
            eachBatch: async ({ batch, resolveOffset, heartbeat }) => {
              const limit = limits.get(batch.partition) ?? 0;
              let last: string | undefined;
              for (const message of batch.messages) {
                if (Number(message.offset) >= limit) break;
                if (message.value) await handler(message.value.toString(), message.key?.toString() ?? '');
                resolveOffset(message.offset);
                last = message.offset;
                count += 1;
                await heartbeat();
              }
              if (commit && last !== undefined) {
                const offset = String(Number(last) + 1);
                await consumer.commitOffsets([{ topic: batch.topic, partition: batch.partition, offset }]);
              }
              if (Number(batch.lastOffset()) + 1 >= limit) ends.delete(batch.partition);
              if (ends.size === 0) {
                clearTimeout(timeout);
                resolve();
              }
            },
          })
          .catch(reject);
      });
      return count;
    } finally {
      await consumer.disconnect().catch(() => {});
      if (temporary) await admin.deleteGroups([groupId]).catch(() => {});
      await admin.disconnect();
    }
  }

  return {
    ensureTopics,

    async lag(groupId, topics) {
      const admin = kafka.admin();
      await admin.connect();
      try {
        const committed = await admin.fetchOffsets({ groupId: prefix + groupId, topics: topics.map(name) });
        return await Promise.all(
          topics.map(async (topic) => {
            const done = new Map(
              committed.find((c) => c.topic === name(topic))?.partitions.map((p) => [p.partition, Number(p.offset)]),
            );
            const ends = await admin.fetchTopicOffsets(name(topic));
            // No committed offset is -1: everything still in the topic is waiting.
            const lag = ends.reduce((sum, p) => {
              const at = done.get(p.partition) ?? -1;
              return sum + Math.max(0, Number(p.high) - (at < 0 ? Number(p.low) : at));
            }, 0);
            return { topic, lag };
          }),
        );
      } finally {
        await admin.disconnect();
      }
    },

    publish,

    async consume(groupId, topics, handler) {
      await ensureTopics();
      const consumer = kafka.consumer({ groupId: prefix + groupId });
      await consumer.connect();
      try {
        await consumer.subscribe({ topics: topics.map(name), fromBeginning: true });
        await consumer.run({
          partitionsConsumedConcurrently: 3,
          eachBatchAutoResolve: false,
          eachBatch: async ({ batch, resolveOffset, heartbeat, isRunning, isStale }) => {
            for (let i = 0; i < batch.messages.length; i += CHUNK) {
              if (!isRunning() || isStale()) return;
              const chunk = batch.messages.slice(i, i + CHUNK);
              const records = chunk.flatMap((m) =>
                m.value ? [{ value: m.value.toString(), key: m.key?.toString() ?? '' }] : [],
              );
              const rejected = await handler(records);
              // Written before the offset moves: a crash in between repeats them, it cannot lose them.
              if (rejected.length) await setAside(groupId, batch.topic.slice(prefix.length), rejected);
              resolveOffset(chunk[chunk.length - 1].offset);
              await heartbeat();
            }
          },
        });
      } catch (err) {
        await consumer.disconnect().catch(() => {});
        throw err;
      }
      return () => consumer.disconnect();
    },

    replay(topic, handler) {
      return readToEnd(topic, `replay-${randomUUID()}`, handler, { commit: false, temporary: true });
    },

    drain(topic, groupId, handler, commit) {
      return readToEnd(topic, groupId, handler, { commit, temporary: false });
    },

    async deleteTopics() {
      if (!prefix) throw new Error('refusing to delete topics without TOPIC_PREFIX');
      const admin = kafka.admin();
      await admin.connect();
      try {
        const existing = await admin.listTopics();
        const topics = Object.values(TOPICS).map(name).filter((t) => existing.includes(t));
        if (topics.length) await admin.deleteTopics({ topics });
        topicsReady = false;
      } finally {
        await admin.disconnect();
      }
    },

    async close() {
      await producer?.disconnect();
      producer = undefined;
    },
  };
}

/** Starts a consumer and keeps trying while the broker is away, without blocking the service. */
export function keepConsuming(bus: Bus, groupId: string, topics: string[], handler: BatchHandler): () => Promise<void> {
  let stopped = false;
  let stop: (() => Promise<void>) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let starting: Promise<void>;
  const attempt = async (): Promise<void> => {
    try {
      stop = await bus.consume(groupId, topics, handler);
      log.info({ groupId, topics }, 'consuming');
    } catch (err) {
      log.warn({ err: (err as Error).message, groupId }, 'broker unavailable, retrying');
      if (!stopped) timer = setTimeout(() => (starting = attempt()), 2000);
    }
  };
  starting = attempt();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await starting;
    await stop?.();
  };
}

/** Publishes consumer lag for one group, read from the broker at scrape time. */
export function lagMetric(metrics: Metrics, bus: Bus, groupId: string, topics: string[]): void {
  metrics.gauge('consumer_lag_messages', 'Messages waiting for a consumer group', ['group', 'topic'], async () =>
    (await bus.lag(groupId, topics)).map(({ topic, lag }) => [{ group: groupId, topic }, lag]),
  );
}
