import { useCallback, useEffect, useRef, useState } from 'react';
import { call } from './api';

const PRODUCT = 'p1';
const STOCK = 10;
const BUYERS = 30;

interface User {
  id: string;
  token: string;
}
interface Sale {
  store: string;
  users: User[];
}
interface Line {
  at: string;
  text: string;
  correlationId: string | null;
}
type Status = 'PENDING' | 'PAYING' | 'CONFIRMED' | 'CANCELLED';

export function App() {
  const [sale, setSale] = useState<Sale>();
  const [available, setAvailable] = useState<number>();
  const [reservation, setReservation] = useState<string>();
  const [order, setOrder] = useState<{ id: string; status: Status }>();
  const [lines, setLines] = useState<Line[]>([]);
  const [busy, setBusy] = useState(false);
  /** Who buys next: every shopper in this sale buys at most once. */
  const next = useRef(0);

  const log = useCallback((text: string, correlationId: string | null = null) => {
    setLines((old) => [{ at: new Date().toLocaleTimeString(), text, correlationId }, ...old].slice(0, 40));
  }, []);

  // The product list, once a second: it is fed by events, so this shows how far behind it is.
  useEffect(() => {
    if (!sale) return;
    const read = async () => {
      const reply = await call<{ products?: { available: number }[] }>(`/api/stores/${sale.store}/products`);
      if (reply.status === 200) setAvailable(reply.body.products?.[0]?.available);
    };
    void read();
    const timer = setInterval(() => void read().catch(() => {}), 1000);
    return () => clearInterval(timer);
  }, [sale]);

  const shopper = order || reservation ? sale?.users[next.current - 1] : sale?.users[next.current];

  useEffect(() => {
    if (!order || !shopper || order.status === 'CONFIRMED' || order.status === 'CANCELLED') return;
    const timer = setTimeout(async () => {
      const reply = await call<{ status?: Status }>(`/api/orders/${order.id}`, { token: shopper.token }).catch(() => undefined);
      const status = reply?.body.status ?? order.status;
      if (status !== order.status) log(`Order is ${status}`, reply?.correlationId);
      setOrder({ id: order.id, status });
    }, 500);
    return () => clearTimeout(timer);
  }, [order, shopper, log]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (err) {
      log(`Request failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const start = () =>
    run(async () => {
      const store = `demo-${Date.now()}`;
      const reply = await call<{ users?: User[] }>('/api/eval/setup', {
        body: { store_id: store, product_id: PRODUCT, stock: STOCK, users: BUYERS },
      });
      if (reply.status === 404) return log('Demo sales are switched off on this server (EVAL_ENABLED is not true).');
      if (!reply.body.users) return log(`Setup answered ${reply.status}`, reply.correlationId);
      next.current = 0;
      setReservation(undefined);
      setOrder(undefined);
      setAvailable(STOCK);
      setSale({ store, users: reply.body.users });
      log(`New sale: ${STOCK} units, ${BUYERS} shoppers`, reply.correlationId);
    });

  const describe = (status: number, retryAfter: string | null) =>
    status === 409 ? 'sold out (409)' : status === 429 ? `told to retry in ${retryAfter ?? '1'} s (429)` : `answered ${status}`;

  const reserve = () =>
    run(async () => {
      const user = sale!.users[next.current];
      setOrder(undefined);
      setReservation(undefined);
      const reply = await call<{ reservation_id?: string }>('/api/cart/reserve', {
        token: user.token,
        body: { store_id: sale!.store, product_id: PRODUCT, qty: 1 },
      });
      if (!reply.body.reservation_id) return log(`Reserve: ${describe(reply.status, reply.retryAfter)}`, reply.correlationId);
      next.current += 1;
      setReservation(reply.body.reservation_id);
      log(`Shopper ${next.current} holds 1 unit`, reply.correlationId);
    });

  const pay = () =>
    run(async () => {
      const user = sale!.users[next.current - 1];
      // The key is tied to the reservation, so pressing twice cannot charge twice.
      const reply = await call<{ id?: string; status?: Status }>('/api/checkout', {
        token: user.token,
        key: `demo-${reservation}`,
        body: { reservation_id: reservation },
      });
      if (!reply.body.id) return log(`Checkout: ${describe(reply.status, reply.retryAfter)}`, reply.correlationId);
      log(`Order is ${reply.body.status}`, reply.correlationId);
      setOrder({ id: reply.body.id, status: reply.body.status ?? 'PENDING' });
    });

  /** Everyone left asks at the same moment. Only as many as there are units may win. */
  const rush = () =>
    run(async () => {
      const rest = sale!.users.slice(next.current);
      next.current = sale!.users.length;
      setReservation(undefined);
      setOrder(undefined);
      const replies = await Promise.all(
        rest.map((user) =>
          call('/api/cart/reserve', { token: user.token, body: { store_id: sale!.store, product_id: PRODUCT, qty: 1 } }),
        ),
      );
      const count = (status: number) => replies.filter((r) => r.status === status).length;
      log(
        `${rest.length} shoppers rushed: ${count(200)} got a unit, ${count(409)} sold out, ${rest.length - count(200) - count(409)} other`,
      );
    });

  const shoppersLeft = sale ? sale.users.length - next.current : 0;

  return (
    <main>
      <h1>Blinkut flash sale</h1>
      <p>A live view of the real API: stock is reserved, paid through the mock provider and synced by events.</p>

      <button onClick={start} disabled={busy}>
        {sale ? 'Restart the sale' : 'Start a demo sale'}
      </button>

      {sale && (
        <section className="stock">
          <div>
            <span className="number">{available ?? '–'}</span>
            <span>units in the product list</span>
          </div>
          <div>
            <span className="number">{shoppersLeft}</span>
            <span>shoppers yet to try</span>
          </div>
          <div>
            <span className="number">{order?.status ?? (reservation ? 'HELD' : '–')}</span>
            <span>current order</span>
          </div>
        </section>
      )}

      {sale && (
        <p className="actions">
          <button onClick={reserve} disabled={busy || shoppersLeft === 0}>
            Next shopper reserves
          </button>
          <button onClick={pay} disabled={busy || !reservation || !!order}>
            Pay
          </button>
          <button onClick={rush} disabled={busy || shoppersLeft === 0}>
            Everyone left rushes at once
          </button>
        </p>
      )}

      <ol aria-live="polite">
        {lines.map((line, i) => (
          <li key={lines.length - i}>
            <time>{line.at}</time> {line.text}
            {line.correlationId && <code title="correlation id: search the logs for it">{line.correlationId.slice(0, 8)}</code>}
          </li>
        ))}
      </ol>
    </main>
  );
}
