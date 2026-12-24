import { Counter, Gauge, Histogram, Registry } from 'prom-client';
import { log } from './logger';

/** One registry per app, so several apps can share a process in tests. */
export class Metrics {
  readonly registry = new Registry();
  readonly requests = new Counter({
    name: 'http_requests_total',
    help: 'HTTP requests answered',
    labelNames: ['method', 'route', 'status'] as const,
    registers: [this.registry],
  });
  readonly duration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'Time to answer',
    labelNames: ['method', 'route'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  counter<T extends string>(name: string, help: string, labelNames: readonly T[]): Counter<T> {
    return (
      (this.registry.getSingleMetric(name) as Counter<T> | undefined) ??
      new Counter({ name, help, labelNames, registers: [this.registry] })
    );
  }

  histogram<T extends string>(name: string, help: string, labelNames: readonly T[], buckets: number[]): Histogram<T> {
    return (
      (this.registry.getSingleMetric(name) as Histogram<T> | undefined) ??
      new Histogram({ name, help, labelNames, buckets, registers: [this.registry] })
    );
  }

  /** A gauge read at scrape time. If the source is unreachable the series is absent, never a stale zero. */
  gauge(name: string, help: string, labelNames: string[], read: () => Promise<[Record<string, string>, number][]>): void {
    if (this.registry.getSingleMetric(name)) return;
    new Gauge({
      name,
      help,
      labelNames,
      registers: [this.registry],
      async collect() {
        try {
          const values = await read();
          this.reset();
          for (const [labels, value] of values) this.set(labels, value);
        } catch (err) {
          this.reset();
          if (!labelNames.length) this.remove();
          log.warn({ err: (err as Error).message, metric: name }, 'metric unavailable');
        }
      },
    });
  }
}
