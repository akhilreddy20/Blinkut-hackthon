import { useEffect, useRef, useState } from 'react';
import { useSale, canTry, STOCK, BUYERS, type Shopper, type State } from './useSale';

const LABEL: Record<State, string> = {
  waiting: 'has not tried',
  retry: 'told to retry',
  held: 'holds a unit',
  paying: 'paying',
  sold: 'bought a unit',
  soldout: 'sold out',
  failed: 'payment failed, unit returned',
  expired: 'hold expired, unit returned',
};

const MARK: Partial<Record<State, string>> = { held: 'H', paying: '…', sold: '✓', soldout: '×', failed: '!', expired: '!', retry: '↻' };

function Shelf({ shoppers, now }: { shoppers: Shopper[]; now: number }) {
  const owners = shoppers
    .filter((s) => s.state === 'sold' || s.state === 'paying' || s.state === 'held')
    .sort((a, b) => (a.wonAt ?? 0) - (b.wonAt ?? 0));
  return (
    <ul className="shelf" aria-label={`Shelf of ${STOCK} units`}>
      {Array.from({ length: Math.max(STOCK, owners.length) }, (_, i) => {
        const owner = owners[i];
        const state = i >= STOCK ? 'oversold' : (owner?.state ?? 'free');
        const left = owner?.heldUntil ? Math.max(0, Math.ceil((owner.heldUntil - now) / 1000)) : 0;
        return (
          <li key={i} className={`crate ${state}`}>
            <strong>{{ free: 'Free', held: 'Held', paying: 'Paying', sold: 'Sold', oversold: 'Oversold' }[state as 'free']}</strong>
            <span>{owner ? `Shopper ${owner.n}` : ''}</span>
            <span className="clock">{state === 'held' ? `${left}s left` : ''}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function App() {
  const sale = useSale();
  const { shoppers, lines, busy, listed } = sale;
  const [now, setNow] = useState(Date.now());
  const copied = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [copy, setCopy] = useState<string>();

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);

  const count = (...states: State[]) => shoppers.filter((s) => states.includes(s.state)).length;
  const held = count('held');
  const paying = count('paying');
  const sold = count('sold');
  const free = STOCK - held - paying - sold;
  const canAsk = canTry(shoppers).length;

  const copyId = (id: string) => {
    void navigator.clipboard?.writeText(id).then(() => {
      setCopy(id);
      clearTimeout(copied.current);
      copied.current = setTimeout(() => setCopy(undefined), 1500);
    });
  };

  return (
    <main>
      <header>
        <h1>{BUYERS} shoppers. {STOCK} units. Nobody buys an eleventh.</h1>
        <p>
          Every button calls the live API. Stock is reserved in Postgres, payment runs through a mock provider, and the
          product list updates from events.
        </p>
      </header>

      <section className="stage" aria-label="The sale">
        <Shelf shoppers={shoppers} now={now} />

        <p className="tally">
          {sale.started ? (
            <>
              <span>
                {free} free + {held} held + {paying} paying + {sold} sold = <b>{free + held + paying + sold}</b>
              </span>
              <span className={listed === free ? 'agree' : 'behind'}>
                {listed === undefined
                  ? 'Reading the product list'
                  : listed === free
                    ? `The product list agrees: ${listed} free`
                    : `The product list says ${listed} free and is catching up`}
              </span>
            </>
          ) : (
            <span>Start a sale to put {STOCK} units on the shelf.</span>
          )}
        </p>

        <div className="actions">
          {!sale.started ? (
            <button className="primary" onClick={sale.start} disabled={busy}>
              Start a sale
            </button>
          ) : (
            <>
              <button className="primary" onClick={sale.rush} disabled={busy || canAsk === 0}>
                Everyone rushes at once
              </button>
              <button onClick={sale.reserveOne} disabled={busy || canAsk === 0}>
                One shopper reserves
              </button>
              <button onClick={sale.payAll} disabled={busy || held === 0}>
                Pay for held units
              </button>
              <button onClick={sale.payTwice} disabled={busy || held === 0}>
                Press pay twice
              </button>
              <button className="quiet" onClick={sale.start} disabled={busy}>
                Restart
              </button>
            </>
          )}
        </div>
      </section>

      <div className="below">
        <section>
          <h2>Shoppers</h2>
          <ul className="shoppers">
            {shoppers.map((s) => (
              <li key={s.n} className={s.state} title={`Shopper ${s.n}: ${LABEL[s.state]}`}>
                <span>{s.n}</span>
                <b aria-hidden="true">{MARK[s.state]}</b>
                <span className="sr">{LABEL[s.state]}</span>
              </li>
            ))}
          </ul>
          <p className="legend">H holds a unit, ✓ bought one, × sold out, ↻ told to retry, ! unit returned</p>
        </section>

        <section>
          <h2>What the server said</h2>
          {lines.length === 0 && <p className="legend">Replies appear here, each with an id you can search the logs for.</p>}
          <ol aria-live="polite">
            {lines.map((line) => (
              <li key={line.key} className={line.tone}>
                <time>{line.at}</time>
                <span>{line.text}</span>
                {line.correlationId && (
                  <button className="id" title="Copy the correlation id" onClick={() => copyId(line.correlationId!)}>
                    {copy === line.correlationId ? 'Copied' : line.correlationId.slice(0, 8)}
                  </button>
                )}
              </li>
            ))}
          </ol>
        </section>
      </div>

      <footer>
        <h2>Why the shelf stays honest</h2>
        <dl>
          <div>
            <dt>One statement decides</dt>
            <dd>Postgres takes a unit only if one is available. Redis may turn a shopper away early, but never grants stock.</dd>
          </div>
          <div>
            <dt>A payment happens once</dt>
            <dd>Checkout carries an idempotency key, so a second press returns the same order.</dd>
          </div>
          <div>
            <dt>Stock comes back</dt>
            <dd>A failed payment, or a hold left unpaid for two minutes, returns the unit to the shelf.</dd>
          </div>
        </dl>
        <p>
          <a href="https://github.com/akhilreddy20/Blinkut-hackthon">Source code, architecture and load test results</a>
        </p>
      </footer>
    </main>
  );
}

