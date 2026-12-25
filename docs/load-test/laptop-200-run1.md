# Load test: review profile

Target http://gateway:3000, store load-1798141017872, 20 products x 100 units, 1000 users, 60 s per step.

| Target arrivals/s | Achieved RPS | p95 ms | p99 ms | Errors % | Shed % | Dropped arrivals | Held up |
|---|---|---|---|---|---|---|---|
| 200 | 436 | 2584 | 10002 | 2.92 | 0.93 | 1883 | no |

Breaking point: first step that did not hold up was 200/s.
A step holds up if errors and shed requests are at most 1%, p95 at most 2000 ms and dropped arrivals at most 1%.
Dropped arrivals mean k6 had no free virtual user: check the load generator's CPU before blaming the server.

| Endpoint | Requests | median ms | p95 ms | p99 ms | 429 |
|---|---|---|---|---|---|
| browse | 7636 | 418 | 9837 | 10007 | 0 |
| reserve | 2483 | 1096 | 10003 | 10021 | 243 |
| checkout | 1350 | 1057 | 2346 | 2995 | 0 |
| order | 14675 | 363 | 1283 | 1824 | 0 |

409 sold out: 212
429 by reason: rate_limited 0, waiting_room 0, waiting_room_unavailable 243, busy 0, upstream_unavailable 0, other 0
Orders: CONFIRMED 131, CANCELLED 2, PAYING 1141, PENDING 0
Unexpected errors: 764. Idempotency mismatches: 0.

Oversell is not measured by k6. Check it in the database: npm run load:verify -- load-1798141017872
