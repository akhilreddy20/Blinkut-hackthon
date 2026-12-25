# Load test: review profile

Target http://gateway:3000, store load-1798141121652, 20 products x 100 units, 1000 users, 60 s per step.

| Target arrivals/s | Achieved RPS | p95 ms | p99 ms | Errors % | Shed % | Dropped arrivals | Held up |
|---|---|---|---|---|---|---|---|
| 200 | 434 | 1423 | 2543 | 0.00 | 0.52 | 771 | no |

Breaking point: first step that did not hold up was 200/s.
A step holds up if errors and shed requests are at most 1%, p95 at most 2000 ms and dropped arrivals at most 1%.
Dropped arrivals mean k6 had no free virtual user: check the load generator's CPU before blaming the server.

| Endpoint | Requests | median ms | p95 ms | p99 ms | 429 |
|---|---|---|---|---|---|
| browse | 8172 | 181 | 838 | 1248 | 0 |
| reserve | 3059 | 481 | 1835 | 4307 | 135 |
| checkout | 1714 | 1370 | 2809 | 3118 | 0 |
| order | 13103 | 421 | 1125 | 1469 | 0 |

409 sold out: 895
429 by reason: rate_limited 0, waiting_room 0, waiting_room_unavailable 135, busy 0, upstream_unavailable 0, other 0
Orders: CONFIRMED 1599, CANCELLED 29, PAYING 1, PENDING 0
Unexpected errors: 0. Idempotency mismatches: 0.

Oversell is not measured by k6. Check it in the database: npm run load:verify -- load-1798141121652
