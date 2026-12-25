# Load test: review profile

Target http://gateway:3000, store load-1798141369587, 20 products x 100 units, 1000 users, 60 s per step.

| Target arrivals/s | Achieved RPS | p95 ms | p99 ms | Errors % | Shed % | Dropped arrivals | Held up |
|---|---|---|---|---|---|---|---|
| 100 | 188 | 206 | 506 | 0.00 | 0.00 | 0 | yes |

Breaking point: not reached.
A step holds up if errors and shed requests are at most 1%, p95 at most 2000 ms and dropped arrivals at most 1%.
Dropped arrivals mean k6 had no free virtual user: check the load generator's CPU before blaming the server.

| Endpoint | Requests | median ms | p95 ms | p99 ms | 429 |
|---|---|---|---|---|---|
| browse | 4201 | 7 | 97 | 258 | 0 |
| reserve | 1800 | 29 | 285 | 535 | 0 |
| checkout | 1486 | 60 | 549 | 1173 | 0 |
| order | 3772 | 11 | 121 | 269 | 0 |

409 sold out: 22
429 by reason: rate_limited 0, waiting_room 0, waiting_room_unavailable 0, busy 0, upstream_unavailable 0, other 0
Orders: CONFIRMED 1387, CANCELLED 31, PAYING 0, PENDING 0
Unexpected errors: 0. Idempotency mismatches: 0.

Oversell is not measured by k6. Check it in the database: npm run load:verify -- load-1798141369587
