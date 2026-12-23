// 20 buyers go from reserve to a paid order on a running stack. Needs EVAL_ENABLED=true.
const base = process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const post = async (path, body, headers = {}) => {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return res.json();
};

(async () => {
  const item = { store_id: `flow-${Date.now()}`, product_id: 'p1' };
  const { users } = await post('/api/eval/setup', { ...item, stock: 20, users: 20 });
  const started = Date.now();
  const statuses = [];
  for (const { token } of users) {
    const auth = { authorization: `Bearer ${token}` };
    const { reservation_id } = await post('/api/cart/reserve', { ...item, qty: 1 }, auth);
    let order = await post('/api/checkout', { reservation_id }, { ...auth, 'idempotency-key': `flow-${reservation_id}` });
    const id = order.id;
    for (let i = 0; i < 100 && (order.status === 'PENDING' || order.status === 'PAYING'); i++) {
      await new Promise((done) => setTimeout(done, 200));
      order = await (await fetch(`${base}/api/orders/${id}`, { headers: auth })).json();
    }
    statuses.push(order.status);
  }
  const counts = statuses.reduce((all, s) => ({ ...all, [s]: (all[s] ?? 0) + 1 }), {});
  console.log('order statuses', counts, `in ${Date.now() - started} ms`);
  // The product list is fed by events: outbox, broker, read model. Cancelled orders give stock back.
  const expected = 20 - (counts.CONFIRMED ?? 0);
  let listed;
  for (let i = 0; i < 150 && listed !== expected; i++) {
    await new Promise((done) => setTimeout(done, 200));
    listed = (await (await fetch(`${base}/api/stores/${item.store_id}/products`)).json()).products[0]?.available;
  }
  console.log(`product list shows ${listed} available, expected ${expected}`);
  if (listed !== expected) process.exit(1);
  // A few failures are expected from the mock provider; anything unfinished is a fault.
  if (counts.PENDING || counts.PAYING || !counts.CONFIRMED) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
