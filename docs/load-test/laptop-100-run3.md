# Load test: review profile

Target http://gateway:3000, store load-1798187445369, 20 products x 100 units, 1000 users, 60 s per step.

| Target arrivals/s | Achieved RPS | p95 ms | p99 ms | Errors % | Shed % | Dropped arrivals | Held up |
|---|---|---|---|---|---|---|---|
| 100 | 195 | 707 | 1507 | 0.00 | 0.08 | 45 | yes |

Breaking point: not reached.
A step holds up if errors and shed requests are at most 1%, p95 at most 2000 ms and dropped arrivals at most 1%.
Dropped arrivals mean k6 had no free virtual user: check the load generator's CPU before blaming the server.

| Endpoint | Requests | median ms | p95 ms | p99 ms | 429 |
|---|---|---|---|---|---|
| browse | 4174 | 39 | 355 | 613 | 0 |
| reserve | 1782 | 125 | 999 | 1749 | 9 |
| checkout | 1502 | 242 | 1581 | 2395 | 0 |
| order | 4225 | 60 | 530 | 845 | 0 |

409 sold out: 10
429 by reason: rate_limited 0, waiting_room 0, waiting_room_unavailable 9, busy 0, upstream_unavailable 0, other 0
Orders: CONFIRMED 1386, CANCELLED 32, PAYING 0, PENDING 0
Unexpected errors: 0. Idempotency mismatches: 0.

Oversell is not measured by k6. Check it in the database: npm run load:verify -- load-1798187445369
