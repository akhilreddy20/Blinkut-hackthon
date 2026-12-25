# Load test: review profile

Target <server>, store load-1798189664805, 20 products x 100 units, 1000 users, 60 s per step.

| Target arrivals/s | Achieved RPS | p95 ms | p99 ms | Errors % | Shed % | Dropped arrivals | Held up |
|---|---|---|---|---|---|---|---|
| 100 | 199 | 516 | 988 | 0.00 | 0.08 | 0 | yes |

Breaking point: not reached.
A step holds up if errors and shed requests are at most 1%, p95 at most 2000 ms and dropped arrivals at most 1%.
Dropped arrivals mean k6 had no free virtual user: check the load generator's CPU before blaming the server.

| Endpoint | Requests | median ms | p95 ms | p99 ms | 429 |
|---|---|---|---|---|---|
| browse | 4201 | 25 | 231 | 568 | 0 |
| reserve | 1800 | 49 | 572 | 961 | 9 |
| checkout | 1539 | 81 | 1019 | 1432 | 0 |
| order | 4419 | 34 | 362 | 801 | 0 |

409 sold out: 0
429 by reason: rate_limited 0, waiting_room 0, waiting_room_unavailable 9, busy 0, upstream_unavailable 0, other 0
Orders: CONFIRMED 1431, CANCELLED 33, PAYING 0, PENDING 0
Unexpected errors: 0. Idempotency mismatches: 0.

Oversell is not measured by k6. Check it in the database: npm run load:verify -- load-1798189664805
