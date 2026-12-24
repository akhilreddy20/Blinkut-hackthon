import { randomUUID } from 'node:crypto';
import { Kafka, logLevel, Partitioners, Producer } from 'kafkajs';
import { TOPICS } from '../contracts';
import { env, envInt } from './config';
import { log } from './logger';
import type { Metrics } from './metrics';

export interface OutboundRecord {
  topic: string;
  key: string;
  value: string;
}
export type Handler = (value: string, key: string) => Promise<void>;

/** Everything the services need from the broker. Kafka client details stay in this file. */
export interface Bus {
  ensureTopics(): Promise<void>;
  /** Resolves only when every record is acknowledged. */
  publish(records: OutboundRecord[]): Promise<void>;
  /** At-least-once: a handler that throws sees the same record again. */
  consume(groupId: string, topics: string[], handler: Handler): Promise<() => Promise<void>>;
  /** Feeds a topic from the beginning up to where it ended when called. */
  replay(topic: string, handler: Handler): Promise<number>;
  deleteTopics(): Promise<void>;
  /** Messages the group has not yet processed, per topic. */
  lag(groupId: string, topics: string[]): Promise<{ topic: string; lag: number }[]>;
  close(): Promise<void>;
}

/** Changing the partition count later would break per-key ordering. */
const PARTITIONS = 6;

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

    async publish(records) {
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
    },

    async consume(groupId, topics, handler) {
      await ensureTopics();
      const consumer = kafka.consumer({ groupId: prefix + groupId });
      await consumer.connect();
      try {
        await consumer.subscribe({ topics: topics.map(name), fromBeginning: true });
        await consumer.run({
          eachMessage: async ({ message }) => {
            if (message.value) await handler(message.value.toString(), message.key?.toString() ?? '');
          },
        });
      } catch (err) {
        await consumer.disconnect().catch(() => {});
        throw err;
      }
      return () => consumer.disconnect();
    },

    async replay(topic, handler) {
      await ensureTopics();
      const admin = kafka.admin();
      await admin.connect();
      const groupId = `${prefix}replay-${randomUUID()}`;
      const consumer = kafka.consumer({ groupId });
      let count = 0;
      try {
        const ends = new Map(
          (await admin.fetchTopicOffsets(name(topic)))
            .filter((p) => Number(p.high) > Number(p.low))
            .map((p) => [p.partition, Number(p.high)]),
        );
        if (ends.size === 0) return 0;
        await consumer.connect();
        await consumer.subscribe({ topics: [name(topic)], fromBeginning: true });
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('replay timed out')), 120_000);
          consumer
            .run({
              eachBatch: async ({ batch, resolveOffset, heartbeat }) => {
                for (const message of batch.messages) {
                  if (message.value) await handler(message.value.toString(), message.key?.toString() ?? '');
                  resolveOffset(message.offset);
                  count += 1;
                  await heartbeat();
                }
                const end = ends.get(batch.partition);
                if (end !== undefined && Number(batch.lastOffset()) + 1 >= end) ends.delete(batch.partition);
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
        await admin.deleteGroups([groupId]).catch(() => {});
        await admin.disconnect();
      }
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
export function keepConsuming(bus: Bus, groupId: string, topics: string[], handler: Handler): () => Promise<void> {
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
