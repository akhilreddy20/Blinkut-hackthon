// Run after `npm run up` and `npm run flow`: proves metrics, logs, dashboard and MCP tools work together.
const { readFileSync } = require('node:fs');
const { Sources } = require('../dist/apps/ops-mcp/sources');
const { errorTimeline, traceRequest } = require('../dist/apps/ops-mcp/tools');

const password = /^GRAFANA_ADMIN_PASSWORD=(.*)$/m.exec(readFileSync('.env', 'utf8'))?.[1];
const sources = new Sources();
let failed = false;
const check = async (name, work) => {
  for (let attempt = 1; ; attempt++) {
    try {
      console.log(`ok    ${name}: ${await work()}`);
      return;
    } catch (err) {
      if (attempt === 15) {
        failed = true;
        console.log(`FAIL  ${name}: ${err.message}`);
        return;
      }
      await new Promise((done) => setTimeout(done, 2000));
    }
  }
};

(async () => {
  const now = () => Date.now();
  await check('Prometheus scrapes all six services', async () => {
    const up = await sources.metrics('count by (job) (up == 1)', now() - 60_000, now(), 15);
    if (up.length !== 6) throw new Error(`only ${up.length} up: ${up.map((s) => s.labels.job).join(', ')}`);
    return up.map((s) => s.labels.job).join(', ');
  });
  await check('business metrics are present', async () => {
    const names = ['inventory_oversold_units', 'outbox_oldest_age_seconds', 'consumer_lag_messages', 'webhook_inbox_pending'];
    for (const name of names) {
      const series = await sources.metrics(name, now() - 60_000, now(), 15);
      if (!series.length) throw new Error(`no series for ${name}`);
    }
    return names.join(', ');
  });
  let order;
  await check('Loki receives order logs', async () => {
    const lines = await sources.logs('{project="blinkut",service="checkout"} |= "order changed"', now() - 3600_000, now(), 50);
    order = lines.findLast((l) => l.msg === 'order changed' && l.fields.status === 'CONFIRMED')?.fields.order_id;
    if (!order) throw new Error('no confirmed order in the last hour: run npm run flow first');
    return `${lines.length} lines`;
  });
  await check('one order can be traced across services', async () => {
    const text = await traceRequest(sources, { id: String(order) });
    const seen = /Services seen: (.*)/.exec(text)?.[1] ?? '';
    for (const service of ['checkout', 'gateway', 'payment-mock', 'notification']) {
      if (!seen.includes(service)) throw new Error(`${service} missing from: ${seen || text}`);
    }
    return seen;
  });
  await check('error_timeline answers', async () => (await errorTimeline(sources, {})).split('\n')[1]);
  await check('Grafana has the dashboard', async () => {
    const res = await fetch('http://127.0.0.1:3030/api/dashboards/uid/blinkut', {
      headers: { authorization: `Basic ${Buffer.from(`admin:${password}`).toString('base64')}` },
    });
    if (!res.ok) throw new Error(`Grafana answered ${res.status}`);
    return `${(await res.json()).dashboard.panels.length} panels at http://127.0.0.1:3030`;
  });
  process.exit(failed ? 1 : 0);
})();
