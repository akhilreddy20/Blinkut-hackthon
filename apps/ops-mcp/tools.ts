import { LogLine, Series, Sources } from './sources';
import { parseTime, toIst } from './time';

export const SERVICES = ['gateway', 'catalog', 'inventory', 'checkout', 'payment-mock', 'notification'] as const;
const ALL = '{project="blinkut"}';
const selector = (service?: string) => (service ? `{project="blinkut",service="${service}"}` : ALL);
const quote = (text: string) => JSON.stringify(text);
const PROBLEM = `level=~"warn|error|fatal"`;

export interface Window {
  from?: string;
  to?: string;
  /** Centre of a ten minute window, when from and to are not given. */
  around?: string;
}

export function window(w: Window, fallbackMinutes: number, now = Date.now()): [number, number] {
  if (w.around) {
    const at = parseTime(w.around, now);
    return [at - 5 * 60_000, Math.min(now, at + 5 * 60_000)];
  }
  const to = w.to ? parseTime(w.to, now) : now;
  const from = w.from ? parseTime(w.from, now) : to - fallbackMinutes * 60_000;
  if (from >= to) throw new Error('"from" must be before "to"');
  if (to - from > 24 * 3600_000) throw new Error('The window is limited to 24 hours');
  return [from, to];
}

const showFields = (fields: Record<string, unknown>) => {
  const text = JSON.stringify(fields);
  return text === '{}' ? '' : ` ${text.length > 600 ? `${text.slice(0, 600)}…` : text}`;
};
const showLine = (l: LogLine, i: number) => `[L${i + 1}] ${toIst(l.at)} ${l.service} ${l.level} ${l.msg}${showFields(l.fields)}`;
const showLabels = (labels: Record<string, string>) =>
  `{${Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(',')}}`;
const round = (n: number) => Math.round(n * 1000) / 1000;

function showSeries(series: Series, id: string): string {
  if (!series.points.length) return `[${id}] ${showLabels(series.labels)} no samples`;
  const values = series.points.map(([, v]) => v);
  const [peakAt, peak] = series.points.reduce((best, p) => (p[1] > best[1] ? p : best));
  const samples = series.points.filter((_, i) => i % Math.ceil(series.points.length / 20) === 0);
  return [
    `[${id}] ${showLabels(series.labels)} min ${round(Math.min(...values))}, max ${round(peak)} at ${toIst(peakAt)}, last ${round(values[values.length - 1])}`,
    `     ${samples.map(([t, v]) => `${toIst(t).slice(11, 19)}=${round(v)}`).join(' ')}`,
  ].join('\n');
}

const range = (from: number, to: number) => `Window: ${toIst(from)} to ${toIst(to)}`;

export async function queryLogs(
  sources: Sources,
  args: Window & { service?: string; problems_only?: boolean; contains?: string; limit?: number },
  now = Date.now(),
): Promise<string> {
  const [from, to] = window(args, 15, now);
  const limit = Math.min(args.limit ?? 50, 200);
  let query = selector(args.service);
  if (args.contains) query += ` |= ${quote(args.contains)}`;
  if (args.problems_only) query += ` | json level="level" | ${PROBLEM}`;
  const lines = await sources.logs(query, from, to, limit);
  if (!lines.length) {
    return `${range(from, to)}\nNo log lines matched ${query}. This is not proof nothing happened: check that log shipping was up.`;
  }
  const cut = lines.length === limit ? `\nOnly the newest ${limit} lines are shown; narrow the window for the rest.` : '';
  return `${range(from, to)}\n${lines.map(showLine).join('\n')}${cut}`;
}

export async function queryMetrics(sources: Sources, args: Window & { query: string }, now = Date.now()): Promise<string> {
  const [from, to] = window(args, 15, now);
  const step = Math.max(5, Math.ceil((to - from) / 1000 / 120));
  const series = await sources.metrics(args.query, from, to, step);
  if (!series.length) return `${range(from, to)}\nNo data for ${args.query}. Absence of a series is not a zero.`;
  return `${range(from, to)}\nQuery: ${args.query} (step ${step}s)\n${series.slice(0, 20).map((s, i) => showSeries(s, `M${i + 1}`)).join('\n')}`;
}

/** The signals worth comparing when something goes wrong. */
const SIGNALS: [string, string][] = [
  ['5xx answers per second', 'sum by (job, route) (rate(http_requests_total{status=~"5.."}[1m])) > 0'],
  ['refusals per second at the gateway', 'sum by (route, reason) (rate(gateway_refused_total[1m])) > 0'],
  ['p95 latency in seconds', 'histogram_quantile(0.95, sum by (job, le) (rate(http_request_duration_seconds_bucket[1m])))'],
  ['open circuits', 'max by (dependency) (circuit_open) > 0'],
  ['outbox lag in seconds', 'max by (outbox) (outbox_oldest_age_seconds) > 1'],
  ['consumer lag in messages', 'max by (group) (consumer_lag_messages) > 0'],
  ['services down', 'up == 0'],
];

export async function errorTimeline(
  sources: Sources,
  args: Window & { service?: string },
  now = Date.now(),
): Promise<string> {
  const [from, to] = window(args, 30, now);
  const query = `${selector(args.service)} | json level="level" | ${PROBLEM}`;
  const length = to - from;
  const [lines, before, ...signals] = await Promise.all([
    sources.logs(query, from, to, 1000),
    sources.logs(query, from - length, from, 1000),
    ...SIGNALS.map(([, q]) => sources.metrics(q, from, to, Math.max(15, Math.ceil(length / 1000 / 60)))),
  ]);

  const buckets = new Map<string, Map<string, number>>();
  const first = new Map<string, LogLine>();
  for (const l of lines) {
    const minute = toIst(l.at).slice(0, 16);
    const kind = `${l.service} ${l.level} "${l.msg}"`;
    const bucket = buckets.get(minute) ?? new Map<string, number>();
    bucket.set(kind, (bucket.get(kind) ?? 0) + 1);
    buckets.set(minute, bucket);
    if (!first.has(kind)) first.set(kind, l);
  }

  const out = [
    range(from, to),
    `Warning and error lines: ${lines.length}${lines.length === 1000 ? '+ (capped)' : ''}; in the same length of time before: ${before.length}${before.length === 1000 ? '+' : ''}.`,
  ];
  if (buckets.size) {
    out.push('', 'Per minute (IST):');
    for (const [minute, kinds] of buckets) {
      out.push(`  ${minute}  ${[...kinds].map(([kind, n]) => `${n}x ${kind}`).join('; ')}`);
    }
    out.push('', 'First line of each kind:', ...[...first.values()].slice(0, 15).map(showLine));
  }
  let id = 0;
  for (const [i, [title, q]] of SIGNALS.entries()) {
    // Latency always returns series; show it only beside something that went wrong.
    const series = signals[i];
    if (!series.length) continue;
    out.push('', `${title} (${q}):`, ...series.slice(0, 8).map((s) => showSeries(s, `M${++id}`)));
  }
  const failing = lines.length > 0 || signals[0].length > 0;
  out.push(
    '',
    failing
      ? 'Reading: these are observations that coincide in time, not a proven cause. Follow a correlation_id from the lines above with trace_request before stating one.'
      : 'INSUFFICIENT EVIDENCE: no warning or error lines and no 5xx series in this window. Do not state a cause. Check the time and date, and that Loki and Prometheus were collecting then.',
  );
  return out.join('\n');
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/**
 * One request across services. An order or reservation id is first turned into the
 * correlation ids that mention it, so reserve, checkout and webhook appear together.
 */
export async function traceRequest(sources: Sources, args: Window & { id: string }, now = Date.now()): Promise<string> {
  const [from, to] = window(args, 6 * 60, now);
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(args.id)) throw new Error('id must be a correlation, order, reservation or event id');
  const mentions = await sources.logs(`${ALL} |= ${quote(args.id)}`, from, to, 200);
  if (!mentions.length) {
    return `${range(from, to)}\nINSUFFICIENT EVIDENCE: no log line mentions ${args.id}. Widen the window with "from"/"to".`;
  }
  const ids = new Set<string>();
  for (const l of mentions) {
    const c = l.fields.correlation_id;
    if (typeof c === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(c)) ids.add(c);
  }
  const related = [...ids].slice(0, 5);
  const lines = related.length
    ? await sources.logs(`${ALL} |~ ${quote([args.id, ...related].join('|'))}`, from, to, 200)
    : mentions;
  const services = [...new Set(lines.map((l) => l.service))].join(', ');
  const hint = UUID.test(args.id) ? '' : ' (ids that are not UUIDs match as plain text)';
  return `${range(from, to)}\nCorrelation ids: ${related.join(', ') || 'none found'}${hint}\nServices seen: ${services}\n${lines.map(showLine).join('\n')}`;
}
