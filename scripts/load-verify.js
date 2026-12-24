// The oversell check, from the database itself. Run it on the machine that runs the stack:
//   npm run load:verify -- <store id>        (no id: the most recent load-test store)
// VERIFY_DATABASE_URL uses a local psql against that database instead of the Compose container.
const { spawnSync } = require('node:child_process');

function sql(query) {
  const url = process.env.VERIFY_DATABASE_URL;
  const flags = ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-f', '-'];
  const [command, args] = url
    ? ['psql', [url, ...flags]]
    : ['docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'blinkut', ...flags]];
  const run = spawnSync(command, args, { input: query, encoding: 'utf8' });
  if (run.error || run.status !== 0) throw new Error(run.error?.message ?? run.stderr);
  return run.stdout.trim();
}

// One statement, so every number comes from the same snapshot.
const report = (store) => `
WITH stock AS (
  SELECT product_id, epoch, seeded, available FROM inventory.stock WHERE store_id = '${store}'
), live AS (
  SELECT r.product_id,
    COALESCE(SUM(r.qty) FILTER (WHERE r.status IN ('HELD','PAYING','CONFIRMED')), 0) AS taken,
    COALESCE(SUM(r.qty) FILTER (WHERE r.status = 'CONFIRMED'), 0) AS confirmed
  FROM inventory.reservations r JOIN stock s ON s.product_id = r.product_id AND s.epoch = r.epoch
  WHERE r.store_id = '${store}' GROUP BY r.product_id
), paid AS (
  SELECT o.product_id, SUM(o.qty) AS units
  FROM checkout.orders o
  JOIN inventory.reservations r ON r.order_id = o.id AND r.status = 'CONFIRMED'
  JOIN stock s ON s.product_id = r.product_id AND s.epoch = r.epoch
  WHERE o.store_id = '${store}' AND o.status = 'CONFIRMED' GROUP BY o.product_id
)
SELECT json_build_object(
  'products', count(*),
  'seeded_units', COALESCE(sum(s.seeded), 0),
  'available_units', COALESCE(sum(s.available), 0),
  'held_or_sold_units', COALESCE(sum(l.taken), 0),
  'confirmed_units', COALESCE(sum(l.confirmed), 0),
  'confirmed_order_units', COALESCE(sum(p.units), 0),
  'oversold_units', COALESCE(sum(GREATEST(COALESCE(l.taken, 0) - s.seeded, 0)), 0),
  'negative_stock_rows', count(*) FILTER (WHERE s.available < 0),
  'drift_units', COALESCE(sum(abs(s.seeded - s.available - COALESCE(l.taken, 0))), 0),
  'unfinished_orders', (SELECT count(*) FROM checkout.orders WHERE store_id = '${store}' AND status IN ('PENDING','PAYING'))
)
FROM stock s LEFT JOIN live l USING (product_id) LEFT JOIN paid p USING (product_id);`;

(async () => {
  const store =
    process.argv[2] ??
    sql("SELECT store_id FROM inventory.stock WHERE store_id LIKE 'load-%' ORDER BY store_id DESC LIMIT 1;");
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(store)) throw new Error('no load-test store found; pass a store id');

  let result;
  for (let i = 0; i < 45; i++) {
    result = JSON.parse(sql(report(store)));
    if (!result.unfinished_orders && result.confirmed_order_units === result.confirmed_units) break;
    await new Promise((done) => setTimeout(done, 2000));
  }
  console.log(`store ${store}`);
  console.table(result);

  const problems = [
    !result.products && 'the store has no stock rows',
    result.oversold_units > 0 && 'OVERSOLD',
    result.negative_stock_rows > 0 && 'negative stock',
    result.drift_units !== 0 && 'stock and reservations disagree',
    result.confirmed_order_units !== result.confirmed_units && 'confirmed orders and confirmed reservations disagree',
    result.unfinished_orders > 0 && 'orders still unfinished after 90 s',
  ].filter(Boolean);
  console.log(problems.length ? `FAILED: ${problems.join(', ')}` : 'OK: zero oversell, stock adds up');
  process.exit(problems.length ? 1 : 0);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
