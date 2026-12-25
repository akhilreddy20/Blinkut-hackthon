export interface Reply<T = Record<string, unknown>> {
  status: number;
  body: T;
  retryAfter: string | null;
  correlationId: string | null;
}

export async function call<T = Record<string, unknown>>(
  path: string,
  options: { token?: string; body?: unknown; key?: string } = {},
): Promise<Reply<T>> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.key) headers['idempotency-key'] = options.key;
  if (options.body) headers['content-type'] = 'application/json';
  const res = await fetch(path, {
    method: options.body ? 'POST' : 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  return {
    status: res.status,
    body: (await res.json().catch(() => ({}))) as T,
    retryAfter: res.headers.get('retry-after'),
    correlationId: res.headers.get('x-correlation-id'),
  };
}
