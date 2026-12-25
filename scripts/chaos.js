// Kills both consumers while orders are flowing, brings them back, and checks nothing was lost or
// done twice. Run on the machine that runs the stack, with EVAL_ENABLED=true:  npm run chaos
const { spawnSync } = require('node:child_process');

const base = process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const CONSUMERS = ['catalog', 'notification'];
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

function compose(args, input) {
  const run = spawnSync('docker', ['compose', ...args], { input, encoding: 'utf8' });
  if (run.error || run.status !== 0) throw new Error(run.error?.message ?? run.stderr);
  return run.stdout.trim();
}
const sql = (query) =>
  compose(['exec', '-T', 'postgres', 'psql', '-X', '-q', '-A', '-t', '-U', 'postgres', '-d', 'blinkut', '-v', 'ON_ERROR_STOP=1', '-f', '-'], query);

const post = async (path, body, headers = {}) => {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return res.json();
};

/** Reserve, pay, and wait for the order to finish. */
async function buy(item, token) {
  const auth = { authorization: `Bearer ${token}` };
  const { reservation_id } = await post('/api/cart/reserve', { ...item, qty: 1 }, auth);
  let order = await post('/api/checkout', { reservation_id }, { ...auth, 'idempotency-key': `chaos-${reservation_id}` });
  const id = order.id;
  for (let i = 0; i < 100 && (order.status === 'PENDING' || order.status === 'PAYING'); i++) {
    await wait(200);
    order = await (await fetch(`${base}/api/orders/${id}`, { headers: auth })).json();
  }
  return order.status;
}

/** Stock at the source, stock in the read model, and order events no notification has handled. */
const state = (store) =>
  JSON.parse(
    sql(`SELECT json_build_object(
  'stock', (SELECT available FROM inventory.stock WHERE store_id = '${store}'),
  'read_model', (SELECT available FROM catalog.products WHERE store_id = '${store}'),
  'order_events', count(*),
  'notified', count(i.event_id))
FROM checkout.outbox o LEFT JOIN notification.inbox i ON i.event_id = o.event_id
WHERE o.key LIKE '${store}:%' AND o.envelope->>'type' IN ('order.confirmed', 'order.cancelled', 'order.refunded');`),
  );

const caughtUp = (s) => s.stock === s.read_model && s.order_events === s.notified;

(async () => {
  const item = { store_id: `chaos-${Date.now()}`, product_id: 'p1' };
  const { users } = await post('/api/eval/setup', { ...item, stock: 60, users: 45 });
  const statuses = [];
  const shop = async (from, to) => {
    for (const { token } of users.slice(from, to)) statuses.push(await buy(item, token));
  };

  console.log('1. 15 buyers with everything running');
  await shop(0, 15);

  let down;
  try {
    console.log(`2. killing ${CONSUMERS.join(' and ')}, then 15 more buyers`);
    compose(['kill', ...CONSUMERS]);
    await shop(15, 30);
    await wait(1000);
    down = state(item.store_id);
    console.log('   while they are down:', down);
  } finally {
    console.log('3. starting them again, then 15 more buyers');
    compose(['start', ...CONSUMERS]);
  }
  const restarted = Date.now();
  await shop(30, 45);

  let now = state(item.store_id);
  // A killed consumer keeps its partitions until its session times out (30 s).
  while (!caughtUp(now) && Date.now() - restarted < 120_000) {
    await wait(2000);
    now = state(item.store_id);
  }
  console.log('4. after recovery:', now);

  const count = (status) => statuses.filter((s) => s === status).length;
  console.log('order statuses', { CONFIRMED: count('CONFIRMED'), CANCELLED: count('CANCELLED'), total: statuses.length });
  const problems = [
    (!down || caughtUp(down)) && 'the consumers were never behind, so nothing was tested',
    !caughtUp(now) && 'not caught up 120 s after the restart',
    now.stock !== 60 - count('CONFIRMED') && 'stock does not match the confirmed orders',
    count('CONFIRMED') + count('CANCELLED') !== statuses.length && 'some orders never finished',
    now.order_events < statuses.length && 'orders finished without an event',
  ].filter(Boolean);
  console.log(problems.length ? `FAILED: ${problems.join(', ')}` : `OK: caught up, one notification per order`);
  process.exit(problems.length ? 1 : 0);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
