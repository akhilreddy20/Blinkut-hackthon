# Blinkut Flash Sale

Zero-oversell inventory for a festival spike. Design: [docs/DESIGN.md](docs/DESIGN.md). API: [docs/openapi.yaml](docs/openapi.yaml).

**Built so far (Phases 1 to 3):** gateway auth, contracts, reservations with expiry, the sold-out gate, eval stock seeding, the checkout saga, signed webhooks and the mock payment provider.
The product list answers 501, and events stay in the outbox, until Phase 4.

## Run it (Windows PowerShell)

Needs Node 22.12 or newer and Docker Desktop.

```powershell
npm ci
npm run env:init     # writes .env with random secrets
npm run infra:up     # Postgres, Redis, Redpanda
npm test
npm run up           # everything, behind https://localhost
```

`npm test` uses its own database (`blinkut_test`) and Redis database, so a running stack does not disturb it.
With the stack up, `npm run race` fires 500 concurrent reserves at 100 units through the gateway,
and `npm run flow` takes 20 buyers from reserve to a paid order.

The mock provider fails 2% of payments and sends 10% of webhooks twice (`PAYMENT_FAILURE_RATE`, `PAYMENT_DUPLICATE_RATE` in `.env`).

`npm run down` stops it. Caddy signs its own certificate for `localhost`, so use `curl.exe -k`.
The database password is set when the volume is first created. If you regenerate `.env`, run `docker compose down -v` (this deletes local data).

## Assumptions

1. Requests use `Authorization: Bearer <token>`. Product browsing needs no token.
2. The brief does not define the webhook body. Ours is [docs/webhook.schema.json](docs/webhook.schema.json).
3. The brief has no price field. Checkout holds prices; a product without one costs 9900 paise.
4. Checkout returns 201 once the charge is accepted. Clients poll `GET /api/orders/:id`.
5. Checking out an expired reservation returns the order as `CANCELLED`. A second key for a reservation that already has an order gets 409.
6. Reserve has no idempotency key in the contract, so a client retry can create a second hold, which expires.
7. `qty` is 1 to 10. Ids are 1 to 64 characters of `A-Z a-z 0-9 _ . -`.
