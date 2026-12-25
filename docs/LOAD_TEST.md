# Load test report

All numbers come from runs made on 2026-12-25 with code `993f72c`, except where a later commit is named. Raw outputs are in [load-test/](load-test/).

## Result

- On the deployed server (2 vCPU) the system holds **100 arrivals/s (191 requests/s)** and **breaks at 150 arrivals/s**.
- Throughput topped out near **544 requests/s**. **3,000 requests/s was not reached**, and no step above 300 arrivals/s was run.
- The limit is the server's CPU.
- **Zero oversell** in every run below, checked with SQL after each.
- Under load, confirmation is slow: at the end of the ramp about half the orders k6 followed (3,381 of 6,661) were still `PAYING` when it stopped waiting for them. All of them finished later.

One ramp run was made. Treat the figures as one sample, not a guarantee.

## Setup

| | |
|---|---|
| Server | AWS `m7i-flex.large` (2 vCPU, 8 GiB), Mumbai, Ubuntu 26.04, Docker Compose, HTTPS through Caddy |
| Processes | 3 gateways, 2 checkouts, one each of the other services, Postgres, Redis, Redpanda, and the monitoring stack on the same machine |
| Load generator | k6 2.3.0 in Docker on a laptop (i5-1135G7), over a home internet connection |
| Data | 20 products x 2,000 units, 2,000 users, 60 s per step |
| Traffic | 70% product list, 30% reserve. 80% of reservations check out, then poll the order |

"Arrivals" counts product-list and reserve requests. Checkouts and order polls come on top, so requests per second is higher.

## Ramp on the server

A step holds up if errors and shed requests are at most 1%, p95 at most 2,000 ms and dropped arrivals at most 1%.

| Arrivals/s | Requests/s | p95 ms | p99 ms | Errors | Shed | Dropped arrivals | Server CPU busy | Held up |
|---|---|---|---|---|---|---|---|---|
| 50 | 91 | 44 | 60 | 0.00% | 0.00% | 0 | 61-65% | yes |
| 100 | 191 | 418 | 893 | 0.00% | 0.08% | 12 (0.2%) | 83-100% | yes |
| 150 | 444 | 1,432 | 2,592 | 0.00% | 0.00% | 906 (10%) | 91-100% | **no** |
| 200 | 513 | 1,549 | 2,567 | 0.00% | 0.04% | 1,632 (14%) | 91-100% | no |
| 300 | 544 | 2,818 | 3,969 | 0.00% | 0.10% | 3,732 (21%) | 99-100% | no |

CPU is from `vmstat` every 10 s ([server-vmstat.txt](load-test/server-vmstat.txt)). The idle stack already uses about 15%. There was no swapping and no steal time. From 150/s up to about 90 tasks were waiting for a CPU.

A dropped arrival means every k6 virtual user was still busy. Most were buyers, who wait for their order. The load generator's CPU was not recorded during this run.

### Per endpoint, over the whole ramp

These mix the healthy and the overloaded steps.

| Endpoint | Requests | Median ms | p95 ms | p99 ms |
|---|---|---|---|---|
| Product list | 33,081 | 283 | 1,826 | 2,651 |
| Reserve | 8,646 | 601 | 2,332 | 3,114 |
| Checkout | 7,240 | 1,441 | 3,705 | 4,342 |
| Order status | 58,004 | 430 | 1,781 | 2,595 |

### Refusals and errors

- 409 sold out: 0 (stock was set high on purpose so that later steps still did real work).
- 429: 54, all `waiting_room_unavailable`. No `rate_limited`, `waiting_room`, `busy` or `upstream_unavailable`.
- Unexpected errors: 0. Idempotency mismatches: 0.

### Oversell check

From the database on the server ([server-verify.txt](load-test/server-verify.txt)): 40,000 seeded, 6,746 confirmed, 33,254 available, 0 oversold, 0 negative stock rows, 0 drift, 0 unfinished orders.

## Dashboard during the ramp

![Stock checks, rate, errors, p95 and refusals](screenshots/ramp-dashboard-1.png)

![Consumer lag, outbox, queues, orders and warnings](screenshots/ramp-dashboard-2.png)

Read from these graphs, so approximate:

- No 5xx responses and no open circuits.
- The product read model fell up to about 3,000 messages behind at the highest steps, so the list shown to shoppers was stale then. It caught up within about a minute of the load ending.
- Outbox backlog stayed around 100 events or fewer.
- Orders in `PAYING` peaked around 700.

## Smaller profile on a laptop

The whole stack and k6 on one laptop (i5-1135G7, 4 cores, 8 logical), monitoring on, 20 products x 100 units.

| Arrivals/s | Run | Requests/s | p95 ms | Errors | Shed | Dropped | 409 | 429 | Held up |
|---|---|---|---|---|---|---|---|---|---|
| 100 | [1](load-test/laptop-100-run1.md) | 188 | 206 | 0.00% | 0.00% | 0 | 22 | 0 | yes |
| 100 | [2](load-test/laptop-100-run2.md) | 188 | 135 | 0.00% | 0.00% | 0 | 0 | 0 | yes |
| 200 | [1](load-test/laptop-200-run1.md) | 436 | 2,584 | 2.92% | 0.93% | 1,883 | 212 | 243 | no |
| 200 | [2](load-test/laptop-200-run2.md) | 434 | 1,423 | 0.00% | 0.52% | 771 | 895 | 135 | no |

At 200/s the laptop was about 98-100% busy. The 429s were `waiting_room_unavailable`: the gateway allows Redis 200 ms to answer, and missed that when the CPU was full. All four runs had zero oversell and no unfinished orders.

`npm run load:review` runs 100 arrivals/s. It was 200 until these runs showed that this laptop does not hold that; the passing runs above used `STEPS=100`, which is the same test. For 200, set `STEPS=200`.

## Review profile with commits `585d1f5` and `c5abbc6`

One run each. `585d1f5` writes the read model once per product per batch and adds the dead-letter queue.
`c5abbc6` changes only the k6 script.

| Where the stack ran | Script | Requests/s | p95 ms | Errors | Shed | Dropped arrivals | Held up |
|---|---|---|---|---|---|---|---|
| [Laptop](load-test/laptop-100-run3.md) (with k6) | `585d1f5` | 195 | 707 | 0.00% | 0.08% | 45 | yes |
| [Server, run 1](load-test/server-review-run1.md), k6 on the laptop | `585d1f5` | 273 | 1,358 | 0.00% | 0.14% | 99 (1.7%) | **no** |
| [Server, run 2](load-test/server-review-run2.md), k6 on the laptop | `c5abbc6` | 199 | 516 | 0.00% | 0.08% | 0 | yes |

All three had zero oversell, zero drift and no unfinished orders in the database (1,386, 1,336 and 1,431 units
confirmed).

Server run 1 failed only on dropped arrivals. k6 began with 150 buyer virtual users and grew to 220, and it drops
arrivals while it adds them. `c5abbc6` creates them all before the step, and run 2 dropped none. Run 2 was also much
faster, which the script change does not explain. Run 1 came shortly after the services were rebuilt, which may be why;
that was not tested.

## Not shown by these tests

- Behaviour with more than 2 vCPU on the server. Whether more CPU raises the limit in proportion is untested.
- Which container used the server's CPU.
- The waiting room under real queueing: with 20 products its admission rate is hardly reached.
- Repeatability of the ramp.

## Run it again

On the load machine (PowerShell):

```powershell
$env:BASE_URL="https://<server>"
$env:STEPS="50,100,150,200,300"; $env:STOCK="2000"
npm run load:ramp
Remove-Item Env:BASE_URL, Env:STEPS, Env:STOCK
```

On the server, with the store id the report prints:

```bash
sudo node scripts/load-verify.js load-XXXX
```
