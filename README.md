# Blinkut Flash Sale

Zero-oversell inventory for a festival spike. Design: [docs/DESIGN.md](docs/DESIGN.md). API: [docs/openapi.yaml](docs/openapi.yaml).

**Built so far (Phases 1 to 6):** gateway auth, contracts, reservations with expiry, the sold-out gate, eval stock seeding, the checkout saga, signed webhooks, the mock payment provider, the outbox relay, the product read model and notifications, and spike protection (rate limits, waiting room, load shedding, circuit breakers), metrics, logs, a Grafana dashboard and a read-only MCP server.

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
The gateway runs as 3 replicas and checkout as 2 (`GATEWAY_REPLICAS` and `CHECKOUT_REPLICAS` in `.env`), because one Node process uses one core for its own code.

With the stack up, `npm run race` fires 500 concurrent reserves at 100 units through the gateway,
and `npm run flow` takes 20 buyers from reserve to a paid order.

The mock provider fails 2% of payments and sends 10% of webhooks twice (`PAYMENT_FAILURE_RATE`, `PAYMENT_DUPLICATE_RATE` in `.env`).

`npm run readmodel:rebuild` empties the product read model and replays `blinkut.stock`. That topic is compacted
(the latest event per product is kept with no time limit). Time-based retention or deleting the topic would break the rebuild.
The list is incomplete while the rebuild runs.

`npm run down` stops it.

## Load test

k6 runs in Docker, so there is nothing to install. Each run calls eval setup (`EVAL_ENABLED=true`), then browses, reserves, checks out and polls.

```powershell
npm run load:smoke     # 20 arrivals/s for 20 s: does the script work?
npm run load:review    # 200 arrivals/s for 60 s: small profile for reviewers
npm run load:ramp      # 250 to 3,000 arrivals/s, 60 s per step, about 8 minutes
npm run load:verify    # oversell check in the database, for the latest run
npm run load:diagnose  # the review profile, recording CPU, database waits and logs while it runs, then the check
```

To test a deployed site, set the address first: `$env:BASE_URL="https://your.domain"`. Run k6 on a different machine from the app, and run `load:verify` on the app machine with the store id the report prints. Remove the variable afterwards with `Remove-Item Env:BASE_URL`.

Settings: `STEPS`, `STEP_SECONDS`, `USERS`, `STOCK` (per product), `PRODUCTS`, `CHECKOUT_RATIO`, `MAX_VUS`. With 20 products the waiting room (500 admissions per second per product) is hardly reached; use `PRODUCTS=1` to exercise it.

Reports are written to `load/results/` (not committed). "Arrivals" counts browse and reserve requests; checkouts and order polls come on top, so read the achieved RPS column. No capacity figures are published yet.

## Observability

`npm run up` also starts Prometheus (9090), Loki (3100), Alloy and Grafana, all bound to 127.0.0.1.
Open http://127.0.0.1:3030 and sign in as `admin` with `GRAFANA_ADMIN_PASSWORD` from `.env`; the Blinkut
dashboard is the home page. Run `npm run env:init` once if your `.env` is older than this setting.
Alloy mounts the Docker socket to read container logs, which gives it control of Docker on that machine.

`npm run flow` then `npm run obs:check` confirms that metrics, logs, dashboard and MCP tools work together.

### Ask questions about an incident (MCP)

`ops-mcp` has four read-only tools: `query_logs`, `query_metrics`, `error_timeline` and `trace_request`.
Times are IST. Run `npm run build`, then add it to your MCP client (Claude Desktop: `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "blinkut-ops": { "command": "node", "args": ["C:\\path\\to\\Blinkut\\dist\\apps\\ops-mcp\\main.js"] }
  }
}
```

Then ask: "Why did checkout errors spike at 20:03?" The tools return numbered log lines and metric series to
cite, and say when there is not enough evidence. `LOKI_URL` and `PROMETHEUS_URL` point them elsewhere. Caddy signs its own certificate for `localhost`, so use `curl.exe -k`.
The database password is set when the volume is first created. If you regenerate `.env`, run `docker compose down -v` (this deletes local data).

## Assumptions

1. Requests use `Authorization: Bearer <token>`. Product browsing needs no token.
2. The brief does not define the webhook body. Ours is [docs/webhook.schema.json](docs/webhook.schema.json).
3. The brief has no price field. Checkout holds prices; a product without one costs 9900 paise.
4. Checkout returns 201 once the charge is accepted. Clients poll `GET /api/orders/:id`.
5. Checking out an expired reservation returns the order as `CANCELLED`. A second key for a reservation that already has an order gets 409.
6. Reserve has no idempotency key in the contract, so a client retry can create a second hold, which expires.
7. A 429 carries `Retry-After`. Retrying a queued reserve keeps your place; a place not retried for 30 s is lost.
8. A flash product is one seeded by eval setup or listed in `FLASH_PRODUCTS`. Limits are in `.env.example`; none are load tested yet.
9. `qty` is 1 to 10. Ids are 1 to 64 characters of `A-Z a-z 0-9 _ . -`.
