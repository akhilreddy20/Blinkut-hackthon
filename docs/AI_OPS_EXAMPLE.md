# An answered incident question

Asked on 2026-12-25 about a laptop run: **"Why did checkout errors spike at 05:16?"** (read as 17:16 IST).

**How it was answered.** First, on 2026-12-25, Claude queried Loki and Prometheus directly through a browser. On
2026-12-26 it asked the same question through the `blinkut-ops` MCP server, on the same stored data. That second pass
was not blind: Claude already knew the first answer. The answer below is the corrected one, and both passes support it.

## Through the MCP server

| Call | What it returned |
|---|---|
| `error_timeline`, 17:14 to 17:20 | 179 warning and error lines, none in the six minutes before; `payment-mock` down (`up == 0`); gateway `503` on `/api/checkout` |
| `trace_request` on `4d8f82a8` | One order across five services, from `PAYING` through the timeout and the reconciler to `CONFIRMED` |
| `query_metrics` | About 68 checkout requests answered `503` (a Prometheus estimate; the logs have 71) |

The first run through MCP counted some lines twice (140 orders left for the reconciler instead of 91), because Loki
returned the same line from two streams. The tools now count such a line once, with a test for it.

## Answer

The trigger was the payment provider being down. `up{job="payment-mock"}` is 0 from about **17:16:05 to 17:17:05**,
and the service logged `service listening` again at 17:17:04.

| Time (IST) | Seen |
|---|---|
| 17:16:28 | First `checkout left for the reconciler`, with `getaddrinfo ENOTFOUND payment-mock` or a timeout |
| 17:16:30 | First gateway `503` on `/api/checkout`, after waiting 5 s for Checkout |
| 17:16:40 | Checkout's circuit for **inventory** opens (twice) |
| 17:17:03 | Checkout's circuit for payments opens |
| 17:17:16 | Correlation id `4d8f82a8` is confirmed, by the reconciler |
| 17:17:30 | No order is left `PENDING` or `PAYING` |

- **Effect:** 71 checkout requests got a 503.
- **Checkout warnings, 17:16 to 17:19:** 91 orders left for the reconciler (61 timeouts, 30 `ENOTFOUND`) and 14 failed
  reconcile attempts (7 circuit open, 5 `ENOTFOUND`, 2 connection refused).
- **Orders:** none stayed unfinished. A 503 did not mean the order was dropped: order `22d626a0` was stored before the
  gateway gave up and was confirmed after the provider returned.

## What the data does not explain

Stopping the payment provider should not break calls to Inventory, but Checkout's inventory circuit opened, and up to
60 orders waited in `PENDING`, which is before payment. Inventory itself looked healthy: p95 about 23 ms, and the calls
that reached it returned 200.

One possible cause, **not tested**: looking up the name of a stopped container is slow, Node runs name lookups on a
small shared thread pool, and those lookups may have held up the lookups for `inventory`.

## Checked against what was done

The incident was made on purpose: `docker compose stop payment-mock`, `npm run load:smoke`, then
`docker compose start payment-mock`. The metrics show the provider down and back as that predicts. The effect on
Inventory calls was not expected.
