// Fires 500 concurrent reserves at 100 units on a running stack. Needs EVAL_ENABLED=true.
const base = process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const json = (body, headers = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

(async () => {
  const item = { store_id: `race-${Date.now()}`, product_id: 'p1' };
  const setup = await fetch(`${base}/api/eval/setup`, json({ ...item, stock: 100, users: 500 }));
  if (!setup.ok) throw new Error(`eval setup answered ${setup.status}`);
  const { users } = await setup.json();
  const started = Date.now();
  const statuses = await Promise.all(
    users.map(async ({ token }) => {
      const res = await fetch(`${base}/api/cart/reserve`, json({ ...item, qty: 1 }, { authorization: `Bearer ${token}` }));
      await res.arrayBuffer();
      return res.status;
    }),
  );
  const counts = statuses.reduce((all, s) => ({ ...all, [s]: (all[s] ?? 0) + 1 }), {});
  console.log('status counts', counts, `in ${Date.now() - started} ms`);
  if (counts[200] !== 100 || counts[409] !== 400) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
