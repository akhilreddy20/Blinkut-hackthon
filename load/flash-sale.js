// Flash-sale load test: eval setup, then browse, reserve, checkout and poll.
// Run it through `npm run load:smoke | load:review | load:ramp` (see README).
import http from 'k6/http';
import { sleep } from 'k6';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://127.0.0.1:3000';
const num = (name, fallback) => Number(__ENV[name] || fallback);

const PROFILES = {
  // rates are browse + reserve arrivals per second; checkout and polls come on top
  smoke: { steps: [20], seconds: 20, users: 200, stock: 10 },
  // 100/s is what the whole stack and k6 sustain together on a 4-core laptop: see docs/LOAD_TEST.md
  review: { steps: [100], seconds: 60, users: 1000, stock: 100 },
  ramp: { steps: [250, 500, 1000, 1500, 2000, 2500, 3000], seconds: 60, users: 2000, stock: 500 },
};
const PROFILE = __ENV.PROFILE || 'smoke';
const base = PROFILES[PROFILE];
if (!base) throw new Error(`PROFILE must be one of ${Object.keys(PROFILES).join(', ')}`);

const STEPS = __ENV.STEPS ? __ENV.STEPS.split(',').map(Number) : base.steps;
const SECONDS = num('STEP_SECONDS', base.seconds);
const USERS = num('USERS', base.users);
const STOCK = num('STOCK', base.stock);
const PRODUCTS = num('PRODUCTS', 20);
const BROWSE_SHARE = num('BROWSE_SHARE', 0.7);
const CHECKOUT_RATIO = num('CHECKOUT_RATIO', 0.8); // the rest abandon the cart and expire
const MAX_VUS = num('MAX_VUS', 2000);
const ENDPOINTS = ['browse', 'reserve', 'checkout', 'order'];
const REFUSALS = ['rate_limited', 'waiting_room', 'waiting_room_unavailable', 'busy', 'upstream_unavailable', 'other'];

const soldOut = new Counter('refused_409_sold_out');
const throttled = new Counter('refused_429');
const failed = new Counter('unexpected_errors');
const mismatched = new Counter('idempotency_mismatches');
const orders = new Counter('orders_final');

const scenarios = {};
// Submetrics only appear in the summary if a threshold names them.
const thresholds = { idempotency_mismatches: ['count==0'], refused_409_sold_out: ['count>=0'] };
STEPS.forEach((rate, i) => {
  const shares = { browse: BROWSE_SHARE, buy: 1 - BROWSE_SHARE };
  for (const [name, share] of Object.entries(shares)) {
    const perSecond = Math.max(1, Math.round(rate * share));
    const scenario = `${name}_${rate}`;
    scenarios[scenario] = {
      executor: 'constant-arrival-rate',
      exec: name,
      rate: perSecond,
      timeUnit: '1s',
      duration: `${SECONDS}s`,
      startTime: `${i * (SECONDS + 10)}s`,
      gracefulStop: '8s',
      // A shopper waits on payment and polls, so holds a virtual user far longer than a browser.
      // k6 drops arrivals while it adds virtual users, so buyers get all of theirs before the step starts.
      preAllocatedVUs: Math.min(MAX_VUS, name === 'buy' ? perSecond * 6 + 50 : perSecond + 10),
      maxVUs: Math.min(MAX_VUS, perSecond * 6 + 50),
      tags: { step: String(rate) },
    };
    thresholds[`dropped_iterations{scenario:${scenario}}`] = ['count>=0'];
    thresholds[`iterations{scenario:${scenario}}`] = ['count>=0'];
  }
  thresholds[`http_reqs{step:${rate}}`] = ['count>=0'];
  thresholds[`http_req_duration{step:${rate}}`] = ['max>=0'];
  thresholds[`http_req_failed{step:${rate}}`] = ['rate>=0'];
  thresholds[`refused_429{step:${rate},reason:busy}`] = ['count>=0'];
  thresholds[`refused_429{step:${rate},reason:upstream_unavailable}`] = ['count>=0'];
  thresholds[`refused_429{step:${rate},reason:waiting_room_unavailable}`] = ['count>=0'];
});
for (const name of ENDPOINTS) {
  thresholds[`http_req_duration{name:${name}}`] = ['max>=0'];
  thresholds[`http_reqs{name:${name}}`] = ['count>=0'];
  thresholds[`refused_429{name:${name}}`] = ['count>=0'];
}
for (const reason of REFUSALS) thresholds[`refused_429{reason:${reason}}`] = ['count>=0'];
for (const status of ['CONFIRMED', 'CANCELLED', 'PAYING', 'PENDING']) thresholds[`orders_final{status:${status}}`] = ['count>=0'];
// The small profiles must be clean. The ramp is meant to find where it stops being clean.
if (PROFILE !== 'ramp') thresholds['http_req_failed{phase:load}'] = ['rate<0.01'];

export const options = {
  scenarios,
  thresholds,
  setupTimeout: '3m',
  discardResponseBodies: false,
  insecureSkipTLSVerify: __ENV.INSECURE === 'true',
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  const store = __ENV.STORE_ID || `load-${Date.now()}`;
  const products = Array.from({ length: PRODUCTS }, (_, i) => `p${i + 1}`);
  let tokens;
  for (const product of products) {
    const res = http.post(
      `${BASE}/api/eval/setup`,
      JSON.stringify({ store_id: store, product_id: product, stock: STOCK, users: tokens ? 1 : USERS }),
      { headers: { 'content-type': 'application/json' }, tags: { name: 'setup' }, timeout: '60s' },
    );
    if (res.status !== 200) exec.test.abort(`eval setup answered ${res.status} (is EVAL_ENABLED=true?)`);
    tokens = tokens || res.json('users').map((u) => u.token);
  }
  return { store, products, tokens };
}

const pick = (list) => list[Math.floor(Math.random() * list.length)];

function params(name, expected, headers) {
  return {
    headers: Object.assign({ 'content-type': 'application/json' }, headers),
    tags: { name, phase: 'load' },
    responseCallback: http.expectedStatuses(...expected),
    timeout: '10s',
  };
}

/** Counts the refusals apart from real errors and returns the reason for a 429. */
function record(res, name, expected) {
  if (res.status === 409) soldOut.add(1, { name });
  if (res.status === 429) {
    let reason = 'other';
    try {
      const error = res.json('error');
      if (REFUSALS.includes(error)) reason = error;
    } catch (_) {
      // not JSON
    }
    throttled.add(1, { name, reason });
    return reason;
  }
  if (!expected.includes(res.status)) failed.add(1, { name, status: String(res.status) });
  return undefined;
}

export function browse(data) {
  const res = http.get(`${BASE}/api/stores/${data.store}/products`, params('browse', [200]));
  record(res, 'browse', [200]);
}

export function buy(data) {
  const auth = { authorization: `Bearer ${pick(data.tokens)}` };
  const body = JSON.stringify({ store_id: data.store, product_id: pick(data.products), qty: 1 });

  // A queued shopper comes back when told to, a few times, then gives up.
  let res;
  for (let attempt = 0; attempt < 4; attempt++) {
    res = http.post(`${BASE}/api/cart/reserve`, body, params('reserve', [200, 201, 409, 429], auth));
    if (record(res, 'reserve', [200, 201, 409, 429]) !== 'waiting_room') break;
    sleep(Number(res.headers['Retry-After'] || 1));
  }
  if (res.status !== 200 && res.status !== 201) return;
  if (Math.random() >= CHECKOUT_RATIO) return;

  const reservation = res.json('reservation_id');
  const checkoutBody = JSON.stringify({ reservation_id: reservation });
  const headers = Object.assign({ 'idempotency-key': `k6-${reservation}` }, auth);
  const paid = http.post(`${BASE}/api/checkout`, checkoutBody, params('checkout', [200, 201, 429], headers));
  record(paid, 'checkout', [200, 201, 429]);
  if (paid.status !== 200 && paid.status !== 201) return;
  const id = paid.json('id');
  let status = paid.json('status');

  if (Math.random() < 0.05) {
    // A double tap: the same key must give the same order.
    const again = http.post(`${BASE}/api/checkout`, checkoutBody, params('checkout', [200, 201, 429], headers));
    record(again, 'checkout', [200, 201, 429]);
    if (again.status < 300 && again.json('id') !== id) mismatched.add(1);
  }

  for (let i = 0; i < 12 && (status === 'PENDING' || status === 'PAYING'); i++) {
    sleep(0.5);
    const order = http.get(`${BASE}/api/orders/${id}`, params('order', [200], auth));
    record(order, 'order', [200]);
    if (order.status === 200) status = order.json('status');
  }
  orders.add(1, { status });
}

export function handleSummary(data) {
  const values = (metric) => (data.metrics[metric] ? data.metrics[metric].values : {});
  const count = (metric) => values(metric).count || 0;
  const ms = (v) => (v === undefined ? '-' : v.toFixed(0));
  const percent = (part, whole) => (whole ? ((100 * part) / whole).toFixed(2) : '0.00');

  let firstBad;
  const steps = STEPS.map((rate) => {
    const duration = values(`http_req_duration{step:${rate}}`);
    const requests = count(`http_reqs{step:${rate}}`);
    const errorRate = values(`http_req_failed{step:${rate}}`).rate || 0;
    const dropped = count(`dropped_iterations{scenario:browse_${rate}}`) + count(`dropped_iterations{scenario:buy_${rate}}`);
    const ran = count(`iterations{scenario:browse_${rate}}`) + count(`iterations{scenario:buy_${rate}}`);
    // Refused because something was overloaded or down, not because of a limit or the queue.
    const shed = ['busy', 'upstream_unavailable', 'waiting_room_unavailable'].reduce(
      (sum, reason) => sum + count(`refused_429{step:${rate},reason:${reason}}`),
      0,
    );
    const broke =
      errorRate > 0.01 || (duration['p(95)'] || 0) > 2000 || shed > requests * 0.01 || dropped > (ran + dropped) * 0.01;
    if (broke && firstBad === undefined) firstBad = rate;
    // The window is the step's arrival time; requests finishing in the grace period are included.
    return `| ${rate} | ${(requests / SECONDS).toFixed(0)} | ${ms(duration['p(95)'])} | ${ms(duration['p(99)'])} | ${(100 * errorRate).toFixed(2)} | ${percent(shed, requests)} | ${dropped} | ${broke ? 'no' : 'yes'} |`;
  });

  const endpoints = ENDPOINTS.map((name) => {
    const d = values(`http_req_duration{name:${name}}`);
    return `| ${name} | ${count(`http_reqs{name:${name}}`)} | ${ms(d.med)} | ${ms(d['p(95)'])} | ${ms(d['p(99)'])} | ${count(`refused_429{name:${name}}`)} |`;
  });

  const store = data.setup_data ? data.setup_data.store : __ENV.STORE_ID || 'unknown';
  const report = [
    `# Load test: ${PROFILE} profile`,
    '',
    `Target ${BASE}, store ${store}, ${PRODUCTS} products x ${STOCK} units, ${USERS} users, ${SECONDS} s per step.`,
    '',
    '| Target arrivals/s | Achieved RPS | p95 ms | p99 ms | Errors % | Shed % | Dropped arrivals | Held up |',
    '|---|---|---|---|---|---|---|---|',
    ...steps,
    '',
    `Breaking point: ${firstBad === undefined ? 'not reached' : `first step that did not hold up was ${firstBad}/s`}.`,
    'A step holds up if errors and shed requests are at most 1%, p95 at most 2000 ms and dropped arrivals at most 1%.',
    'Dropped arrivals mean k6 had no free virtual user: check the load generator\'s CPU before blaming the server.',
    '',
    '| Endpoint | Requests | median ms | p95 ms | p99 ms | 429 |',
    '|---|---|---|---|---|---|',
    ...endpoints,
    '',
    `409 sold out: ${count('refused_409_sold_out')}`,
    `429 by reason: ${REFUSALS.map((r) => `${r} ${count(`refused_429{reason:${r}}`)}`).join(', ')}`,
    `Orders: ${['CONFIRMED', 'CANCELLED', 'PAYING', 'PENDING'].map((s) => `${s} ${count(`orders_final{status:${s}}`)}`).join(', ')}`,
    `Unexpected errors: ${count('unexpected_errors')}. Idempotency mismatches: ${count('idempotency_mismatches')}.`,
    '',
    `Oversell is not measured by k6. Check it in the database: npm run load:verify -- ${store}`,
    '',
  ].join('\n');

  // Tokens are in setup_data: keep them out of the saved file.
  delete data.setup_data;
  const out = { stdout: `\n${report}\n` };
  if (__ENV.RESULTS_DIR) {
    out[`${__ENV.RESULTS_DIR}/${PROFILE}-${store}.md`] = report;
    out[`${__ENV.RESULTS_DIR}/${PROFILE}-${store}.json`] = JSON.stringify(data, null, 2);
  }
  return out;
}
