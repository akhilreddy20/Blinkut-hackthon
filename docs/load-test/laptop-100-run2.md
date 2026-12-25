# Load test: review profile

Target http://gateway:3000, store load-1798141448344, 20 products x 100 units, 1000 users, 60 s per step.

| Target arrivals/s | Achieved RPS | p95 ms | p99 ms | Errors % | Shed % | Dropped arrivals | Held up |
|---|---|---|---|---|---|---|---|
| 100 | 188 | 135 | 332 | 0.00 | 0.00 | 0 | yes |

Breaking point: not reached.
A step holds up if errors and shed requests are at most 1%, p95 at most 2000 ms and dropped arrivals at most 1%.
Dropped arrivals mean k6 had no free virtual user: check the load generator's CPU before blaming the server.

| Endpoint | Requests | median ms | p95 ms | p99 ms | 429 |
|---|---|---|---|---|---|
| browse | 4200 | 6 | 52 | 103 | 0 |
| reserve | 1801 | 24 | 195 | 481 | 0 |
| checkout | 1515 | 50 | 328 | 534 | 0 |
| order | 3769 | 8 | 70 | 130 | 0 |

409 sold out: 0
429 by reason: rate_limited 0, waiting_room 0, waiting_room_unavailable 0, busy 0, upstream_unavailable 0, other 0
Orders: CONFIRMED 1412, CANCELLED 27, PAYING 0, PENDING 0
Unexpected errors: 0. Idempotency mismatches: 0.

Oversell is not measured by k6. Check it in the database: npm run load:verify -- load-1798141448344
