/** Read-only clients: every call here is an HTTP GET. */

export interface LogLine {
  at: number;
  service: string;
  level: string;
  msg: string;
  fields: Record<string, unknown>;
}

export interface Series {
  labels: Record<string, string>;
  points: [number, number][];
}

async function get(base: string, path: string, params: Record<string, string>): Promise<any> {
  const url = `${base}${path}?${new URLSearchParams(params)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) }).catch((err) => {
    throw new Error(`cannot reach ${base}: ${err.cause?.code ?? err.message}`);
  });
  if (!res.ok) throw new Error(`${base} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

function parseLine(nanos: string, raw: string, stream: Record<string, string>): LogLine {
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(raw);
  } catch {
    body = { msg: raw };
  }
  const { level, service, msg, time, ...fields } = body;
  return {
    at: Number(BigInt(nanos) / 1_000_000n),
    service: String(service ?? stream.service ?? 'unknown'),
    level: String(level ?? 'info'),
    msg: String(msg ?? ''),
    fields,
  };
}

export class Sources {
  constructor(
    private readonly loki = process.env.LOKI_URL ?? 'http://127.0.0.1:3100',
    private readonly prometheus = process.env.PROMETHEUS_URL ?? 'http://127.0.0.1:9090',
  ) {}

  /** Newest-first up to `limit`, returned oldest first. */
  async logs(query: string, from: number, to: number, limit: number): Promise<LogLine[]> {
    const data = await get(this.loki, '/loki/api/v1/query_range', {
      query,
      start: `${from}000000`,
      end: `${to}000000`,
      limit: String(limit),
      direction: 'backward',
    });
    // Loki can hold one line in two streams (it splits busy streams, and a shipper may send again),
    // and returns both. The same text at the same nanosecond is one event, so count it once.
    const seen = new Set<string>();
    return (data.data.result as { stream: Record<string, string>; values: [string, string][] }[])
      .flatMap(({ stream, values }) =>
        values
          .filter(([t, line]) => !seen.has(t + line) && seen.add(t + line))
          .map(([t, line]) => parseLine(t, line, stream)),
      )
      .sort((a, b) => a.at - b.at);
  }

  async metrics(query: string, from: number, to: number, stepSeconds: number): Promise<Series[]> {
    const data = await get(this.prometheus, '/api/v1/query_range', {
      query,
      start: String(from / 1000),
      end: String(to / 1000),
      step: String(stepSeconds),
    });
    return (data.data.result as { metric: Record<string, string>; values: [number, string][] }[]).map((r) => ({
      labels: r.metric,
      points: r.values.map(([t, v]): [number, number] => [t * 1000, Number(v)]).filter(([, v]) => Number.isFinite(v)),
    }));
  }
}
