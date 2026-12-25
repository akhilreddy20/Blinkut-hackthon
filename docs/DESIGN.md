# Blinkut Flash Sale: design (Phase 0)

Written before the build. Rates, limits and timeouts here are starting defaults; what was measured is in [LOAD_TEST.md](LOAD_TEST.md).

## 1. Architecture

```mermaid
flowchart LR
  C[Client / k6 / demo UI] -->|TLS| CA[Caddy] --> GW[Gateway]
  GW --> CAT[Catalog / read]
  GW --> INV[Inventory]
  GW --> CO[Checkout]
  CO -->|sync, timeout + breaker| INV
  CO -->|charge, query, refund| PAY[Mock payments]
  PAY -->|signed webhook| GW
  INV -->|outbox relay| RP[(Redpanda)]
  CO -->|outbox relay| RP
  RP --> CAT
  RP --> N[Notification worker]
  GW --- R[(Redis)]
  INV --- R
  CAT --- R
  GW & CAT & INV & CO & PAY & N --- PG[(PostgreSQL: one schema and one DB role per service)]
```

Only Caddy is exposed. Each DB role has grants on its own schema only, so a cross-schema query fails instead of relying on review.

Layout: `apps/{gateway,catalog,inventory,checkout,payment-mock,notification,ops-mcp,web}`, `libs/{contracts,common}`, `ops/`, `load/`, `docs/`. All tooling runs through npm scripts in Node or Docker.

## 2. Consistency model

| Data | Guarantee |
|---|---|
| Stock and reservations | Strong. Postgres row lock on `(store, product)` decides |
| Order and payment | Saga. Each step idempotent, recovered by reconciliation |
| Product list | Eventual, versioned, may lag. Never used to grant stock |
| Redis gate | Hint only. May reject, never grants |

Invariant, checked by SQL and exported as a metric:
`available + SUM(qty of HELD, PAYING, CONFIRMED in the current epoch) = seeded`.

## 3. Schemas

```sql
CREATE SCHEMA identity; CREATE SCHEMA inventory; CREATE SCHEMA checkout;
CREATE SCHEMA catalog; CREATE SCHEMA payments; CREATE SCHEMA notification;

CREATE TABLE identity.users (id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE inventory.stock (
  store_id text, product_id text,
  seeded int NOT NULL CHECK (seeded >= 0),
  available int NOT NULL CHECK (available >= 0),
  version bigint NOT NULL DEFAULT 1,
  epoch int NOT NULL DEFAULT 1,
  PRIMARY KEY (store_id, product_id),
  CHECK (available <= seeded));

CREATE TABLE inventory.reservations (
  id uuid PRIMARY KEY, user_id uuid NOT NULL,
  store_id text NOT NULL, product_id text NOT NULL, epoch int NOT NULL,
  qty int NOT NULL CHECK (qty > 0),
  status text NOT NULL CHECK (status IN ('HELD','PAYING','CONFIRMED','RELEASED')),
  version int NOT NULL DEFAULT 1,
  order_id uuid,
  replaces_id uuid UNIQUE REFERENCES inventory.reservations(id),
  release_reason text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX reservations_expiry ON inventory.reservations (expires_at)
  WHERE status IN ('HELD','PAYING');

CREATE TABLE inventory.outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE, topic text NOT NULL, key text NOT NULL,
  envelope jsonb NOT NULL, published_at timestamptz);
CREATE INDEX inventory_outbox_pending ON inventory.outbox (id) WHERE published_at IS NULL;

CREATE TABLE checkout.prices (
  store_id text, product_id text, unit_price_paise bigint NOT NULL,
  PRIMARY KEY (store_id, product_id));

CREATE TABLE checkout.orders (
  id uuid PRIMARY KEY, user_id uuid NOT NULL,
  idempotency_key text NOT NULL, request_hash text NOT NULL,
  reservation_id uuid NOT NULL UNIQUE,
  store_id text, product_id text, qty int, amount_paise bigint,
  status text NOT NULL CHECK (status IN ('PENDING','PAYING','CONFIRMED','CANCELLED')),
  refund_status text CHECK (refund_status IN ('PENDING','DONE')),
  payment_id text, version int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key));

CREATE TABLE checkout.webhook_inbox (
  event_id text PRIMARY KEY, raw bytea NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz, attempts int NOT NULL DEFAULT 0, last_error text);

CREATE TABLE checkout.outbox (LIKE inventory.outbox INCLUDING ALL);

CREATE TABLE catalog.products (
  store_id text, product_id text, name text NOT NULL,
  available int NOT NULL, version bigint NOT NULL,
  PRIMARY KEY (store_id, product_id));

CREATE TABLE payments.payments (
  id text PRIMARY KEY, idempotency_key text NOT NULL UNIQUE,
  order_id uuid NOT NULL, amount_paise bigint NOT NULL,
  status text NOT NULL, refund_key text UNIQUE);

CREATE TABLE notification.inbox (event_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL DEFAULT now());
```

Phase 3 added columns for the order lease, retries and provider scheduling, and the mock provider's delivery queue: see [`db/migrations/002_checkout_payments.sql`](../db/migrations/002_checkout_payments.sql). Only the holder of an order's 30 s lease moves it, so two workers cannot reach different verdicts. The time a lease runs out is also the proof of holding it: every move names it, so a worker that has lost its lease changes nothing and the work is tried again. The write that ends a step gives the lease back.

### The reserve statement

One statement, so the hot row is locked for one round trip plus commit. No row returned means 409.

```sql
-- reserve
WITH s AS (
  UPDATE inventory.stock SET available = available - $1, version = version + 1
  WHERE store_id = $2 AND product_id = $3 AND available >= $1
  RETURNING store_id, product_id, available, version, epoch
), r AS (
  INSERT INTO inventory.reservations (id,user_id,store_id,product_id,epoch,qty,status,expires_at)
  SELECT $4, $5, store_id, product_id, epoch, $1, 'HELD', now() + interval '120 seconds' FROM s
  RETURNING id
), o AS (
  INSERT INTO inventory.outbox (event_id, topic, key, envelope)
  SELECT $6, 'blinkut.stock', s.store_id || ':' || s.product_id,
         jsonb_build_object('event_id', $6, 'type', 'stock.reserved', 'schema_version', 1,
           'aggregate_id', s.store_id || ':' || s.product_id, 'aggregate_version', s.version,
           'occurred_at', now(), 'correlation_id', $7::text,
           'payload', jsonb_build_object('available', s.available, 'reservation_id', r.id, 'qty', $1))
  FROM s, r
)
SELECT id FROM r
```

Order moves in Checkout work the same way: one statement changes the order and writes its event.

**Prepared statements.** Every statement with parameters is prepared once per connection, because Postgres spent as long planning these short statements as running them. A plan made while a table is almost empty can be wrong once a sale has filled it, so `random_page_cost` is 1.1 and `autovacuum_naptime` 10 s: index lookups win from the second page on, and new statistics replace old plans within seconds. After a migration that changes a table, restart the services that read it.

## 4. State machines

```mermaid
stateDiagram-v2
  [*] --> HELD: reserve
  HELD --> PAYING: checkout (deadline extended)
  HELD --> RELEASED: expired
  PAYING --> CONFIRMED: payment succeeded
  PAYING --> RELEASED: payment failed or deadline passed
```

Every transition is `UPDATE ... WHERE status = <expected>`. Releases return stock in the same transaction, and only if the reservation's epoch is still current. The sweeper uses `FOR UPDATE SKIP LOCKED`.

```mermaid
stateDiagram-v2
  [*] --> PENDING: order row inserted
  PENDING --> PAYING: reservation moved to PAYING
  PENDING --> CANCELLED: reservation already released
  PAYING --> CONFIRMED: paid and stock confirmed
  PAYING --> CANCELLED: payment failed
  CANCELLED --> CONFIRMED: late success, stock re-reserved
```

A late success that cannot re-reserve stays CANCELLED with `refund_status` PENDING, then DONE. `CONFIRMED` never moves backwards, so a `failed` event arriving after `succeeded` is ignored.

**Late payment** is handled inside one Inventory operation, `confirm(reservation, order)`, in one transaction:
- PAYING: guarded update to CONFIRMED.
- CONFIRMED (or a replacement exists): return success.
- RELEASED: conditional decrement and insert a CONFIRMED reservation with `replaces_id`. The unique constraint makes a concurrent second attempt roll back, decrement included.
- No stock, or old epoch: return sold out. Checkout then refunds with key `refund:{order_id}`.

## 5. Checkout saga

```mermaid
sequenceDiagram
  participant U as Client
  participant C as Checkout
  participant I as Inventory
  participant P as Provider
  U->>C: POST /checkout (Idempotency-Key)
  C->>C: insert order (two unique constraints)
  C->>I: mark PAYING
  C->>C: order = PAYING
  C->>P: charge, key charge:{order_id}
  C-->>U: order id, status PAYING
  P->>C: signed webhook
  C->>C: verify, store in inbox
  C-->>P: 200
  C->>I: confirm
  C->>C: order = CONFIRMED + outbox row
```

- A webhook is stored already claimed by the process that received it, which applies it straight away. If that process dies, a worker takes the event up when its 10 s claim runs out.
- Same key and body: return the original order. Same key, different body: 422. Different key, same reservation: 409.
- A reconciler picks up orders stuck in PENDING or PAYING, queries the provider, and repeats the charge under the same key only if the provider has none.

### Webhook (assumption: the brief does not define the body)

```json
{ "event_id": "evt_...", "type": "payment.succeeded", "payment_id": "pay_...",
  "order_id": "uuid", "amount_paise": 9900, "currency": "INR", "occurred_at": "ISO-8601" }
```
`type` is `payment.succeeded` or `payment.failed`. Signature is checked over raw bytes (Gateway forwards them untouched), constant-time, within 300 s either way. Bad or stale: 401. Duplicate: 200. Order or amount mismatch: stored, flagged, not applied.

## 6. Events

Envelope: `event_id, type, schema_version, aggregate_id, aggregate_version, occurred_at, correlation_id, payload`. Partition key is always `storeId:productId`.

| Topic | Types | Version source | Consumers |
|---|---|---|---|
| `blinkut.stock` (compacted) | `stock.reset`, `stock.reserved`, `stock.released` | `stock.version`; payload has absolute `available` | Catalog |
| `blinkut.reservations` | `reservation.confirmed` | `reservation.version` | none yet |
| `blinkut.orders` | `order.created`, `order.confirmed`, `order.cancelled`, `order.refunded` | `orders.version` | Notification |
| `blinkut.dead-letters` | messages a consumer refused | none | `npm run dlq` |

**Relay.** One active relay per outbox (advisory lock), publishes in `id` order, and marks a batch only when the broker has acknowledged all of it; otherwise the whole batch is sent again. Because `id` is assigned while the stock row lock is held, ids for one key commit in order. A crash after publish repeats events; consumers absorb this. Topics have 6 partitions, which must not change while ordering matters. Only order events notify the buyer; the inbox is written first, so a crash at that instant loses that one notification rather than sending it twice.

**Replay.** `blinkut.stock` is compacted, so the latest state of every key is kept with no time limit. `npm run readmodel:rebuild` clears the read model and reads from offset 0. Deleting the topic or setting time-based retention breaks this.

## 7. Spike protection

Order of checks on reserve: auth, per-user token bucket, sold-out flag (409 at once, no queueing), waiting room, concurrency limit, database.

- **Rate limit:** token bucket per user for reserve and for checkout, 10/s with a burst of 50. Per IP 10,000/s with a burst of 20,000, since the load generator may use one IP. Fails open if Redis is away.
- **Waiting room:** Redis sorted set per flash product (eval setup or `FLASH_PRODUCTS` marks them), admission by Lua at rate R = 500/s with an initial burst B = 1000. Retries keep their place. `Retry-After` comes from rank / R, capped at 10 s. Places not retried for 30 s are dropped. An admitted user stays admitted until 10 minutes after the last admission; the rate limit bounds them.
- **Defaults:** B at least 1000, so a 500-request concurrency test reaches Postgres instead of being queued. Both are env settings.
- **Sold-out flag:** written with the stock version so an older write cannot close a reopened gate; short TTL as a backstop.
- **Gateway replicas:** `GATEWAY_REPLICAS` processes (default 3). Rate limits, queues and flags are in Redis and so shared; in-flight limits and circuit breakers are per replica. An instance learns a flash product from Redis on its first reserve for it; until then, if Redis is away, it does not know to fail closed for it unless `FLASH_PRODUCTS` lists it.
- **Checkout replicas:** `CHECKOUT_REPLICAS` processes (default 2). They share work through Postgres: order leases, `SKIP LOCKED` for stored webhooks, and an advisory lock that lets one relay publish at a time. Gauges read from Postgres are the same on every replica, so dashboards take their maximum, not their sum.
- **Calls between services:** at most 64 reused connections to each replica. The service name is looked up every second and its replicas take turns. A refused connection is tried again on the next replica, which is safe because no service saw the request.
- **Shedding:** bounded in-flight requests per route and gateway instance (reserve 1000, checkout 500, reads 1000) and a capped DB pool; excess gets 429 + `Retry-After`. Timeouts on service calls; a circuit opens after 20 failures in a row and probes again after 2 s. A 429 from a service is not a failure. The webhook route has no limit of its own.
- **Product list:** served from the read model through a cache with single-flight and stale-while-revalidate. Lists older than 2 s are reloaded before serving (the old one only if that fails); event invalidation is coalesced to one reload per store per 200 ms, so a hot product cannot flush the cache thousands of times a second. It does not call Inventory.

## 8. Eval setup

Enabled by `EVAL_ENABLED=true`, otherwise 404. For one `(store, product)`:
1. Inventory: `epoch + 1`, set `seeded` and `available`, **`version + 1` (never reset)**, release old active reservations without returning stock, write `stock.reset`.
2. Clear the gate and queue keys, set the price, and write the read model directly with the new version.
3. Bulk insert users and return signed tokens.

Keeping `version` monotonic means a delayed event from the previous run is ignored. `epoch` stops old reservations and webhooks from touching new stock.

## 9. Failure cases

| Failure | Handling |
|---|---|
| Crash between order insert and charge | Reconciler resumes |
| Charge times out, outcome unknown | Query provider; same payment key |
| Webhook lost | Reconciler |
| Webhook duplicated or out of order | Inbox dedupe, guarded transitions |
| Expiry races checkout | Guarded update; exactly one wins |
| Success after release | Re-reserve or refund |
| Relay crashes after publish | Republish; version and inbox dedupe |
| Redis down | No early rejection; Postgres still correct; waiting room fails closed with 429 for products the gateway knows are flash sales |
| Redpanda down | Orders continue, outbox grows, read model lags |
| Inventory slow or down | Product list still served; reserve sheds 429 |
| Poison event | Dead-letter topic at once; other failures are retried |

## 10. Observability

JSON logs with `correlation_id` carried through headers, events and payment metadata. A flow keeps one id from checkout through charge, webhook, confirmation and events; a reserve is a separate request unless the client sends the same `x-correlation-id`, so `trace_request` links them through the reservation id.

Every service serves `/metrics` (not routed by Caddy): RED by route pattern, plus `inventory_oversold_units` and `inventory_stock_drift_units` (computed from Postgres at each scrape), `outbox_pending`, `outbox_oldest_age_seconds`, `consumer_lag_messages`, `waiting_room_depth`, `webhook_inbox_pending`, `gateway_refused_total` and `circuit_open`. An unreadable source gives no series, not a zero. Loki is fed by Grafana Alloy (approved 2026-12-23). `ops-mcp` offers read-only `query_logs`, `query_metrics`, `error_timeline`, `trace_request`, with times in IST and numbered lines and series to cite; it reports observations and leaves cause to the reader.

## 11. Assumptions to carry into the README

1. Bearer tokens; webhook body as in section 5.
2. The brief has no price field: Checkout holds prices, eval setup applies a default.
3. Checkout returns as soon as the charge is accepted; clients poll `GET /api/orders/:id`.
4. Checking out an expired reservation returns the order as `CANCELLED`.
5. Reserve has no idempotency key in the contract, so a client retry can create a second hold, which expires.
6. Hold time 120 s, payment deadline 300 s (configurable).

## 12. Scorecard coverage

| Area (points) | Where | Evidence planned | Phase |
|---|---|---|---|
| Architecture and contracts (10) | 1, 6 | OpenAPI, JSON Schemas | 1 |
| Inventory correctness (20) | 3 | 500 vs 100 test, expiry race, invariant SQL | 2 |
| Saga and idempotency (15) | 4, 5 | Late payment, webhook, idempotency tests | 3 |
| Outbox and consumers (15) | 6 | Relay crash and replay tests | 4 |
| Spike protection and caching (10) | 7 | Queue, shed and Inventory-down tests | 5 |
| Load test evidence (10) | | Reproducible k6 report | 7 |
| Observability and AI ops (10) | 10 | Dashboard, sample incident answer | 6 |
| Engineering (10) | | Docs, tests, CI, deployment | all |
| Bonus (+30) | | Chaos test, DLQ, demo UI, only after the above | 8 |

## 13. Known risks (predictions, not measurements)

- One hot `(store, product)` row serialises writes. Likely the first limit for reserves.
- 3,000 RPS on a single VM that also runs Postgres, Redpanda and monitoring may not hold. The load test will record where it breaks.
- At 10x: the hot row, then outbox relay throughput. The usual answer is stock split into buckets, not planned for this build.

## 14. What was checked in Phase 0

On PostgreSQL 16 in a cloud Linux workspace (not Windows):
- The schema SQL applies cleanly.
- The reserve statement, run by `pgbench` with 90 clients and 540 attempts against stock 100, produced 100 reservations, 100 outbox rows with distinct versions, `available = 0` and no failed transactions.
- The four Mermaid diagrams parse (not visually rendered).

This is a check of one statement, not the Phase 2 test through the service at 500 concurrent requests.
