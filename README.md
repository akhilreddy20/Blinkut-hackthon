# Blinkut Flash Sale

Zero-oversell inventory for a festival spike. Architecture: [ARCHITECTURE.md](ARCHITECTURE.md). Design: [docs/DESIGN.md](docs/DESIGN.md). API: [docs/openapi.yaml](docs/openapi.yaml). Load test: [docs/LOAD_TEST.md](docs/LOAD_TEST.md). Walkthrough: [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md).

**Built:** gateway auth, contracts, reservations with expiry, the sold-out gate, eval stock seeding, the checkout saga, signed webhooks, the mock payment provider, the outbox relay, the product read model and notifications, and spike protection (rate limits, waiting room, load shedding, circuit breakers), metrics, logs, a Grafana dashboard, a read-only MCP server, a single-server deployment with a load test, a dead-letter queue with replay, a chaos test and a React demo UI.

## Architecture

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

Only Caddy is exposed. Each service has its own Postgres schema and role. Details are in [docs/DESIGN.md](docs/DESIGN.md).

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

The demo UI (React, Vite; in `apps/web`) is served by Caddy at https://localhost and http://127.0.0.1:3000.
It needs `EVAL_ENABLED=true`, which it uses to create a sale. To work on it: `npm --prefix apps/web ci`, then `npm run web:dev`.

`npm run chaos` kills the catalog and notification consumers while orders flow, restarts them, and checks that the
product list catches up and every order was notified once. It takes a minute or two.

A message a consumer can never process goes to a dead-letter topic. `npm run dlq list` shows what is waiting,
`npm run dlq replay` tries again, and `npm run dlq poison` publishes a broken one to try it with.

`npm run down` stops it.

Caddy signs its own certificate for `localhost`, so use `curl.exe -k`.
The database password is set when the volume is first created. If you regenerate `.env`, run `docker compose down -v` (this deletes local data).

## Test logins

There are no accounts or passwords. `POST /api/eval/setup` (only with `EVAL_ENABLED=true`) seeds stock and returns
users with their bearer tokens. In the demo UI, **Start a sale** does this for you. With the stack up:

```powershell
$sale = Invoke-RestMethod -Method Post http://127.0.0.1:3000/api/eval/setup -ContentType application/json -Body '{"store_id":"s1","product_id":"p1","stock":10,"users":2}'
$sale.users[0].token   # send as: Authorization: Bearer <token>
```

## Environment

`.env.example` lists every setting with a comment. `npm run env:init` copies it to `.env` and fills the secrets.
The webhook secret in it is the test value the brief fixes.

## Feature status

| Feature | Status |
|---|---|
| Reserve with expiry, no oversell | Done; automated tests, race and load runs |
| Checkout saga, idempotency, signed webhooks, refunds | Done; automated tests |
| Outbox, consumers, read model replay, dead letters | Done; automated tests and `npm run chaos` |
| Rate limits, shedding, circuit breakers, waiting room | Done; the load tests did not reach the waiting room's admission rate |
| Metrics, logs, dashboard | Done |
| MCP server | Done; `npm run obs:check` exercises its tools. The [incident example](docs/AI_OPS_EXAMPLE.md) was also answered through it |
| Load test | Done; holds 100 arrivals/s on 2 vCPU, breaks at 150. 3,000 requests/s not reached |
| CI | Tests, race and flow. The chaos test is not part of it |
| Demo UI, single-server deployment with TLS | Done |

## AI usage log

I used Claude (Anthropic) throughout, from 22 to 26 December 2026. **Claude wrote most of the code, tests, load
scripts and documents** from the project brief. I directed the work phase by phase, ran it on my own machines and
reported what broke. Commits are under my GitHub account; the first few share a timestamp because I rewrote the
history on 23 December to put them there.

Why: the brief asks for six services, events, spike protection, observability, load tests and a deployment in a few
days. AI made that breadth possible; the checks below are how I know it works.

| Where | Claude | Me |
|---|---|---|
| Design and services (phases 0-5) | Design, code, tests | Ran them on Windows and Docker, reported failures |
| Observability and MCP (phase 6) | Services' metrics and logs, dashboard, MCP server | Approved adding Grafana Alloy, ran the checks, connected the MCP server |
| Load testing and deployment | k6 scripts, performance changes, report | Created the AWS server, deployed, ran the tests, took the screenshots |
| Final pass | Dead letters, chaos test, demo UI, documents | Asked for a better UI, ran the checks, tried it on the live server |

### What was wrong along the way, and how it showed

| Problem | Found by | Fix |
|---|---|---|
| CI workflow was not valid YAML | CI refused to run it | Corrected, then run on every push |
| A test failed on Windows with `ECONNREFUSED` | My `npm test` run | Retry connections that never reached the server |
| Review load profile failed at 200 arrivals/s on a laptop | My load runs | Measured the PC at ~98-100% CPU; profile set to 100/s, the 200/s failures kept in the report |
| Run on the server dropped arrivals | k6 report | The script now creates its virtual users before the step |
| MCP tools counted some log lines twice | Repeating an incident question through MCP | Count a line once, with a test |

Numbers in the documents come from runs on my laptop, CI or the server, or from Claude's cloud workspace where
stated. What was not measured is marked as such.

## Where to check each requirement

| Area | Evidence |
|---|---|
| Architecture and contracts | [ARCHITECTURE.md](ARCHITECTURE.md), [openapi.yaml](docs/openapi.yaml), [event schemas](docs/events/), `test/contracts.test.ts` |
| Inventory correctness | [reserve statement](docs/DESIGN.md#the-reserve-statement), `test/inventory.test.ts`, `npm run race` |
| Saga and idempotency | `test/checkout.test.ts`, `npm run flow` |
| Outbox and consumers | `test/events.test.ts`, `test/read-model.test.ts`, `npm run chaos`, `npm run dlq list` |
| Spike protection and caching | [design section 7](docs/DESIGN.md#7-spike-protection), `test/spike.test.ts` |
| Load test evidence | [LOAD_TEST.md](docs/LOAD_TEST.md) with raw outputs |
| Observability and AI ops | `npm run obs:check`, [incident example](docs/AI_OPS_EXAMPLE.md), `test/observability.test.ts` |
| Engineering | `npm test` (81 tests), CI, [WALKTHROUGH.md](docs/WALKTHROUGH.md) |

## Load test

k6 runs in Docker, so there is nothing to install. Each run calls eval setup (`EVAL_ENABLED=true`), then browses, reserves, checks out and polls.

```powershell
npm run load:smoke     # 20 arrivals/s for 20 s: does the script work?
npm run load:review    # 100 arrivals/s for 60 s: small profile for reviewers
npm run load:ramp      # 250 to 3,000 arrivals/s, 60 s per step, about 8 minutes
npm run load:verify    # oversell check in the database, for the latest run
npm run load:diagnose  # the review profile, recording CPU, database waits and logs while it runs, then the check
```

To test a deployed site, set the address first: `$env:BASE_URL="https://your.domain"`. Run k6 on a different machine from the app, and run `load:verify` on the app machine with the store id the report prints. Remove the variable afterwards with `Remove-Item Env:BASE_URL`.

Settings: `STEPS`, `STEP_SECONDS`, `USERS`, `STOCK` (per product), `PRODUCTS`, `CHECKOUT_RATIO`, `MAX_VUS`. With 20 products the waiting room (500 admissions per second per product) is hardly reached; use `PRODUCTS=1` to exercise it.

Reports are written to `load/results/` (not committed). "Arrivals" counts browse and reserve requests; checkouts and order polls come on top, so read the achieved RPS column. Measured results are in [docs/LOAD_TEST.md](docs/LOAD_TEST.md).

## Deploy to one server

Tried on an AWS `m7i-flex.large` (2 vCPU, 8 GiB) with Ubuntu 26.04 and 30 GiB of disk. Open ports 80 and 443 to everyone, and 22 to your own address only.

On the server, install Docker Engine with the Compose plugin ([Docker's steps for Ubuntu](https://docs.docker.com/engine/install/ubuntu/)), then:

```bash
git clone https://github.com/akhilreddy20/Blinkut-hackthon.git blinkut
cd blinkut
sudo docker run --rm --user "$(id -u):$(id -g)" -v "$PWD":/app -w /app node:22-alpine node scripts/env-init.js
sed -i 's/^DOMAIN=.*/DOMAIN=203-0-113-10.sslip.io/' .env   # your public IP with dashes, or your own domain
sudo docker compose up -d --build
sudo docker compose ps
```

Caddy gets the HTTPS certificate for `DOMAIN` by itself. The dashboard listens only on the server, so reach it through SSH:

```powershell
ssh -i <key.pem> -L 3131:127.0.0.1:3030 ubuntu@<server ip>   # then open http://127.0.0.1:3131
```

`.env.example` turns the test hooks on (`EVAL_ENABLED=true`): anyone who can reach the server can reset stock. Set it to `false` when not testing (the demo UI then cannot start a sale). The webhook secret is the one the brief fixes, so it is public.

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
cite, and say when there is not enough evidence. `LOKI_URL` and `PROMETHEUS_URL` point them elsewhere.

## Assumptions

1. Requests use `Authorization: Bearer <token>`. Product browsing needs no token.
2. The brief does not define the webhook body. Ours is [docs/webhook.schema.json](docs/webhook.schema.json).
3. The brief has no price field. Checkout holds prices; a product without one costs 9900 paise.
4. Checkout returns 201 once the charge is accepted. Clients poll `GET /api/orders/:id`.
5. Checking out an expired reservation returns the order as `CANCELLED`. A second key for a reservation that already has an order gets 409.
6. Reserve has no idempotency key in the contract, so a client retry can create a second hold, which expires.
7. A 429 carries `Retry-After`. Retrying a queued reserve keeps your place; a place not retried for 30 s is lost.
8. A flash product is one seeded by eval setup or listed in `FLASH_PRODUCTS`. Limits are in `.env.example`; the load tests did not reach the waiting room's admission rate.
9. `qty` is 1 to 10. Ids are 1 to 64 characters of `A-Z a-z 0-9 _ . -`.
