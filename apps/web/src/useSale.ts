import { useCallback, useEffect, useRef, useState } from 'react';
import { call, type Reply } from './api';

const PRODUCT = 'p1';
export const STOCK = 10;
export const BUYERS = 30;
/** The server's default hold, used for the countdown only. */
const HOLD_MS = 120_000;

export type State = 'waiting' | 'retry' | 'held' | 'paying' | 'sold' | 'soldout' | 'failed' | 'expired';

export interface Shopper {
  n: number;
  token: string;
  state: State;
  reservation?: string;
  order?: string;
  wonAt?: number;
  heldUntil?: number;
}

interface Line {
  key: number;
  at: string;
  text: string;
  tone: 'good' | 'bad' | 'plain';
  correlationId: string | null;
}

type OrderStatus = 'PENDING' | 'PAYING' | 'CONFIRMED' | 'CANCELLED';
type OrderBody = { id?: string; status?: OrderStatus; cancel_reason?: string };

const idle = (): Shopper[] => Array.from({ length: BUYERS }, (_, i) => ({ n: i + 1, token: '', state: 'waiting' }));

/** Who may ask: anyone still waiting, and once a unit is back on the shelf, those turned away. */
export function canTry(all: Shopper[]): Shopper[] {
  const taken = all.filter((s) => s.state === 'held' || s.state === 'paying' || s.state === 'sold').length;
  return all.filter((s) => s.state === 'waiting' || s.state === 'retry' || (s.state === 'soldout' && taken < STOCK));
}

export function useSale() {
  const [store, setStore] = useState<string>();
  const [shoppers, setShoppers] = useState<Shopper[]>(idle);
  const [listed, setListed] = useState<number>();
  const [lines, setLines] = useState<Line[]>([]);
  const [busy, setBusy] = useState(false);
  const latest = useRef(shoppers);
  latest.current = shoppers;
  /** Replies that arrive after a restart belong to the old sale and are dropped. */
  const current = useRef<string>(undefined);
  const lineKey = useRef(0);

  const log = useCallback((text: string, correlationId: string | null = null, tone: Line['tone'] = 'plain') => {
    const line = { key: ++lineKey.current, at: new Date().toLocaleTimeString(), text, tone, correlationId };
    setLines((old) => [line, ...old].slice(0, 60));
  }, []);

  const update = useCallback((n: number, change: Partial<Shopper>) => {
    setShoppers((all) => all.map((s) => (s.n === n ? { ...s, ...change } : s)));
  }, []);

  const applyOrder = useCallback(
    (n: number, reply: Reply<OrderBody>) => {
      const { id, status, cancel_reason } = reply.body;
      if (!id || !status) return;
      const before = latest.current[n - 1].state;
      const state: State =
        status === 'CONFIRMED' ? 'sold' : status === 'CANCELLED' ? (cancel_reason === 'reservation_expired' ? 'expired' : 'failed') : 'paying';
      latest.current = latest.current.map((s) => (s.n === n ? { ...s, state, order: id } : s));
      update(n, { state, order: id });
      if (state === before) return;
      if (state === 'sold') log(`Shopper ${n}: order confirmed`, reply.correlationId, 'good');
      if (state === 'failed') log(`Shopper ${n}: payment failed, the unit is back on the shelf`, reply.correlationId, 'bad');
      if (state === 'expired') log(`Shopper ${n}: too late, the hold had expired`, reply.correlationId, 'bad');
    },
    [log, update],
  );

  // Orders still being paid, and the product list, which events feed.
  useEffect(() => {
    if (!store) return;
    let running = false;
    const read = async () => {
      if (running) return;
      running = true;
      try {
        const list = await call<{ products?: { available: number }[] }>(`/api/stores/${store}/products`);
        if (current.current !== store) return;
        if (list.status === 200) setListed(list.body.products?.[0]?.available);
        await Promise.all(
          latest.current
            .filter((s) => s.state === 'paying' && s.order)
            .map(async (s) => {
              const reply = await call<OrderBody>(`/api/orders/${s.order}`, { token: s.token });
              if (current.current === store && reply.status === 200) applyOrder(s.n, reply);
            }),
        );
        for (const s of latest.current) {
          if (s.state === 'held' && s.heldUntil! < Date.now()) {
            update(s.n, { state: 'expired' });
            log(`Shopper ${s.n}: hold expired, the unit is back on the shelf`, null, 'bad');
          }
        }
      } catch {
        // The next tick tries again.
      } finally {
        running = false;
      }
    };
    void read();
    const timer = setInterval(() => void read(), 700);
    return () => clearInterval(timer);
  }, [store, applyOrder, update, log]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (err) {
      log(`Request failed: ${(err as Error).message}`, null, 'bad');
    } finally {
      setBusy(false);
    }
  };

  const start = () =>
    run(async () => {
      const id = `demo-${Date.now()}`;
      const reply = await call<{ users?: { token: string }[] }>('/api/eval/setup', {
        body: { store_id: id, product_id: PRODUCT, stock: STOCK, users: BUYERS },
      });
      if (reply.status === 404) return log('Demo sales are switched off on this server (EVAL_ENABLED is not true).');
      if (!reply.body.users) return log(`Setup answered ${reply.status}`, reply.correlationId, 'bad');
      current.current = id;
      setShoppers(idle().map((s, i) => ({ ...s, token: reply.body.users![i].token })));
      setListed(STOCK);
      setStore(id);
      setLines([]);
      log(`New sale: ${STOCK} units, ${BUYERS} shoppers`, reply.correlationId);
    });

  const reserve = async (shopper: Shopper) => {
    const reply = await call<{ reservation_id?: string }>('/api/cart/reserve', {
      token: shopper.token,
      body: { store_id: current.current, product_id: PRODUCT, qty: 1 },
    });
    const reservation = reply.body.reservation_id;
    const state: State = reservation ? 'held' : reply.status === 409 ? 'soldout' : 'retry';
    const now = Date.now();
    update(shopper.n, { state, reservation, ...(reservation ? { wonAt: now + shopper.n / 1000, heldUntil: now + HOLD_MS } : {}) });
    return { state, reply };
  };

  const eligible = () => canTry(latest.current);

  const reserveOne = () =>
    run(async () => {
      const shopper = eligible()[0];
      const { state, reply } = await reserve(shopper);
      if (state === 'held') log(`Shopper ${shopper.n} holds 1 unit`, reply.correlationId, 'good');
      else if (state === 'soldout') log(`Shopper ${shopper.n}: sold out (409)`, reply.correlationId, 'bad');
      else log(`Shopper ${shopper.n}: answered ${reply.status}, retry in ${reply.retryAfter ?? '1'} s`, reply.correlationId);
    });

  /** Everyone left asks at the same moment. Only as many as there are units may win. */
  const rush = () =>
    run(async () => {
      const rest = eligible();
      const results = await Promise.all(rest.map(reserve));
      const count = (state: State) => results.filter((r) => r.state === state).length;
      const retry = count('retry');
      log(
        `${rest.length} asked at once: ${count('held')} got a unit, ${count('soldout')} sold out${retry ? `, ${retry} told to retry` : ''}`,
        null,
        'good',
      );
    });

  // The key is tied to the reservation, so asking again cannot charge again.
  const checkout = (shopper: Shopper) =>
    call<OrderBody>('/api/checkout', {
      token: shopper.token,
      key: `demo-${shopper.reservation}`,
      body: { reservation_id: shopper.reservation },
    });

  const refused = (n: number, reply: Reply) => log(`Shopper ${n}: checkout answered ${reply.status}`, reply.correlationId, 'bad');

  const payAll = () =>
    run(async () => {
      await Promise.all(
        latest.current
          .filter((s) => s.state === 'held')
          .map(async (s) => {
            const reply = await checkout(s);
            if (reply.body.id) applyOrder(s.n, reply);
            else refused(s.n, reply);
          }),
      );
    });

  const payTwice = () =>
    run(async () => {
      const shopper = latest.current.find((s) => s.state === 'held')!;
      const [first, second] = await Promise.all([checkout(shopper), checkout(shopper)]);
      if (!first.body.id || !second.body.id) return refused(shopper.n, first.body.id ? second : first);
      const same = first.body.id === second.body.id;
      log(
        same
          ? `Shopper ${shopper.n} pressed pay twice: both replies are order ${first.body.id.slice(0, 8)}, one charge`
          : `Shopper ${shopper.n} pressed pay twice and got two orders`,
        second.correlationId,
        same ? 'good' : 'bad',
      );
      applyOrder(shopper.n, first);
    });

  return { started: !!store, shoppers, listed, lines, busy, start, reserveOne, rush, payAll, payTwice };
}
