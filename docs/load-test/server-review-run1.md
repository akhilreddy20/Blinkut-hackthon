# Load test: review profile

Target <server>, store load-1798189147027, 20 products x 100 units, 1000 users, 60 s per step.

| Target arrivals/s | Achieved RPS | p95 ms | p99 ms | Errors % | Shed % | Dropped arrivals | Held up |
|---|---|---|---|---|---|---|---|
| 100 | 273 | 1358 | 2127 | 0.00 | 0.14 | 99 | no |

Breaking point: first step that did not hold up was 100/s.
A step holds up if errors and shed requests are at most 1%, p95 at most 2000 ms and dropped arrivals at most 1%.
Dropped arrivals mean k6 had no free virtual user: check the load generator's CPU before blaming the server.

| Endpoint | Requests | median ms | p95 ms | p99 ms | 429 |
|---|---|---|---|---|---|
| browse | 4172 | 103 | 611 | 1124 | 0 |
| reserve | 1730 | 475 | 1268 | 1778 | 23 |
| checkout | 1421 | 1281 | 2392 | 2812 | 0 |
| order | 9079 | 223 | 786 | 1382 | 0 |

409 sold out: 1
429 by reason: rate_limited 0, waiting_room 0, waiting_room_unavailable 23, busy 0, upstream_unavailable 0, other 0
Orders: CONFIRMED 1336, CANCELLED 20, PAYING 0, PENDING 0
Unexpected errors: 0. Idempotency mismatches: 0.

Oversell is not measured by k6. Check it in the database: npm run load:verify -- load-1798189147027
