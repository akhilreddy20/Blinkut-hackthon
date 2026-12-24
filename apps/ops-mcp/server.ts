import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Sources } from './sources';
import { errorTimeline, queryLogs, queryMetrics, SERVICES, traceRequest } from './tools';

const INSTRUCTIONS = `Read-only operations data for the Blinkut flash sale: logs (Loki) and metrics (Prometheus).
All times are IST (UTC+05:30); "20:03" means the latest 20:03.
To answer "why did X spike at T": call error_timeline with around=T, then trace_request on a correlation_id from a
failing line, and query_metrics to confirm. Cite the [L..] log lines and [M..] series your answer rests on.
Events that happen together are not proof of cause. If the data does not show why, say the evidence is
insufficient and name what is missing.`;

const time = z.string().max(40).optional().describe('IST: "HH:MM" or "YYYY-MM-DD HH:MM"');
const window = {
  from: time,
  to: time,
  around: time.describe('Centre of a 10 minute window, instead of from/to'),
};
const service = z.enum(SERVICES).optional();

export function createOpsServer(sources = new Sources()): McpServer {
  const server = new McpServer({ name: 'blinkut-ops', version: '1.0.0' }, { instructions: INSTRUCTIONS });
  const readOnly = { readOnlyHint: true };
  const reply = async (work: Promise<string>) => {
    try {
      return { content: [{ type: 'text' as const, text: await work }] };
    } catch (err) {
      return { content: [{ type: 'text' as const, text: `Query failed: ${(err as Error).message}` }], isError: true };
    }
  };

  server.registerTool(
    'query_logs',
    {
      description: 'Log lines from the services, oldest first, numbered for citation.',
      inputSchema: {
        ...window,
        service,
        problems_only: z.boolean().optional().describe('Only warnings and errors'),
        contains: z.string().max(200).optional().describe('Plain text the line must contain'),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: readOnly,
    },
    (args) => reply(queryLogs(sources, args)),
  );
  server.registerTool(
    'query_metrics',
    {
      description:
        'A PromQL range query. Series include http_requests_total{job,route,status}, http_request_duration_seconds, ' +
        'gateway_refused_total{route,reason}, inventory_oversold_units, outbox_pending, outbox_oldest_age_seconds, ' +
        'consumer_lag_messages, waiting_room_depth, webhook_inbox_pending, checkout_orders, circuit_open. ' +
        'Gateway and checkout run several replicas: sum their counters, but take max of the gauges, which all read the same source.',
      inputSchema: { ...window, query: z.string().min(1).max(1000) },
      annotations: readOnly,
    },
    (args) => reply(queryMetrics(sources, args)),
  );
  server.registerTool(
    'error_timeline',
    {
      description: 'Warnings and errors per minute, compared with the period before, beside error, latency and lag metrics.',
      inputSchema: { ...window, service },
      annotations: readOnly,
    },
    (args) => reply(errorTimeline(sources, args)),
  );
  server.registerTool(
    'trace_request',
    {
      description: 'Everything logged about one request, by correlation id, order id or reservation id.',
      inputSchema: { ...window, id: z.string().min(8).max(80) },
      annotations: readOnly,
    },
    (args) => reply(traceRequest(sources, args)),
  );
  return server;
}
