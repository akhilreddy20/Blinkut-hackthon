# Architecture

This page is the summary. SQL, state machines and failure cases are in [docs/DESIGN.md](docs/DESIGN.md).

## Diagram

```mermaid
flowchart LR
  C[Client / k6 / demo UI] -->|TLS| CA[Caddy] --> GW[Gateway x3]
  GW --> CAT[Catalog]
  GW --> INV[Inventory]
  GW --> CO[Checkout x2]
  CO -->|timeout + breaker| INV
  CO -->|charge, query, refund| PAY[Mock payments]
  PAY -->|signed webhook| GW
  INV -->|outbox relay| RP[(Redpanda)]
  CO -->|outbox relay| RP
  RP --> CAT
  RP --> N[Notification]
  GW --- R[(Redis)]
  INV --- R
  CAT --- R
  GW & CAT & INV & CO & PAY & N --- PG[(PostgreSQL)]
```

Observability: services expose `/metrics` to Prometheus, logs go through Alloy to Loki, Grafana shows both,
and a read-only MCP server (`ops-mcp`) queries them.

## Data model

One schema and one database role per service. No service can query another's schema, so links between schemas are
ids, not foreign keys. The migrations in [db/migrations](db/migrations) are authoritative.

```mermaid
erDiagram
  STOCK ||--o{ RESERVATION : "holds units of"
  RESERVATION ||--o| ORDER : "paid by (id only)"
  ORDER ||--o| PAYMENT : "charged as (id only)"
  STOCK {
    text store_id PK
    text product_id PK
    int seeded
    int available
    bigint version
    int epoch
  }
  RESERVATION {
    uuid id PK
    uuid user_id
    int qty
    text status "HELD PAYING CONFIRMED RELEASED"
    timestamptz expires_at
    uuid replaces_id "unique"
  }
  ORDER {
    uuid id PK
    text idempotency_key "unique per user"
    uuid reservation_id "unique"
    text status "PENDING PAYING CONFIRMED CANCELLED"
    text refund_status
    timestamptz locked_until "lease"
  }
  PAYMENT {
    text id PK
    text idempotency_key "unique"
    bigint amount_paise
    text status
  }
```

| Schema | Tables |
|---|---|
| `identity` | `users` |
| `inventory` | `stock`, `reservations`, `outbox` |
| `checkout` | `prices`, `orders`, `webhook_inbox`, `outbox` |
| `payments` | `payments`, `deliveries` |
| `catalog` | `products` (read model) |
| `notification` | `inbox` |

Invariant: `available + held + paying + confirmed = seeded`.

## Trade-offs

| Decision | Gained | Given up |
|---|---|---|
| Postgres decides stock in one conditional `UPDATE` | No oversell, simple to prove | One hot product is one hot row |
| Redis gate only rejects, never grants | Redis can fail without overselling | Every accepted reserve still reaches Postgres |
| Saga with a reconciler, not a distributed transaction | Survives a slow or missing payment provider | A client polls; an order can stay `PAYING` for a while |
| Transactional outbox, at-least-once delivery | No lost events | Every consumer must handle repeats |
| Notification records an event before sending | Never sends twice | A crash in between loses that one notification |
| Product list is a cached read model | Reads stay up when Inventory is slow | The count can lag |
| Waiting room, rate limits and shedding | The system refuses early rather than collapsing | Some shoppers get a 429 and retry |
| Redpanda over RabbitMQ or Redis Streams | Order per key and replay | Partition count is hard to change; one broker is a single point of failure |
| Everything on one 2 vCPU server | Cheap to run | Holds 100 arrivals/s and breaks at 150 ([load test](docs/LOAD_TEST.md)) |
