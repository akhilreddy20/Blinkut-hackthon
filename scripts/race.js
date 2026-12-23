// Fires 500 concurrent reserves at 100 units on a running stack. Needs EVAL_ENABLED=true.
const base = process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const json = (body, headers = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

// Windows refuses connections when hundreds arrive at once; those never reached the server, so resending is safe.
async function send(url, init) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      if (err.cause?.code !== 'ECONNREFUSED' || attempt === 100) throw err;
      await new Promise((done) => setTimeout(done, 10 + Math.random() * 40));
    }
  }
}

(async () => {
  const item = { store_id: `race-${Date.now()}`, product_id: 'p1' };
  const setup = await fetch(`${base}/api/eval/setup`, json({ ...item, stock: 100, users: 500 }));
  if (!setup.ok) throw new Error(`eval setup answered ${setup.status}`);
  const { users } = await setup.json();
  const started = Date.now();
  const statuses = await Promise.all(
    users.map(async ({ token }) => {
      const res = await send(`${base}/api/cart/reserve`, json({ ...item, qty: 1 }, { authorization: `Bearer ${token}` }));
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
