# Load test: ramp profile

Target https://<server>, store load-1798181631309, 20 products x 2000 units, 2000 users, 60 s per step.

| Target arrivals/s | Achieved RPS | p95 ms | p99 ms | Errors % | Shed % | Dropped arrivals | Held up |
|---|---|---|---|---|---|---|---|
| 50 | 91 | 44 | 60 | 0.00 | 0.00 | 0 | yes |
| 100 | 191 | 418 | 893 | 0.00 | 0.08 | 12 | yes |
| 150 | 444 | 1432 | 2592 | 0.00 | 0.00 | 906 | no |
| 200 | 513 | 1549 | 2567 | 0.00 | 0.04 | 1632 | no |
| 300 | 544 | 2818 | 3969 | 0.00 | 0.10 | 3732 | no |

Breaking point: first step that did not hold up was 150/s.
A step holds up if errors and shed requests are at most 1%, p95 at most 2000 ms and dropped arrivals at most 1%.
Dropped arrivals mean k6 had no free virtual user: check the load generator's CPU before blaming the server.

| Endpoint | Requests | median ms | p95 ms | p99 ms | 429 |
|---|---|---|---|---|---|
| browse | 33081 | 283 | 1826 | 2651 | 0 |
| reserve | 8646 | 601 | 2332 | 3114 | 54 |
| checkout | 7240 | 1441 | 3705 | 4342 | 0 |
| order | 58004 | 430 | 1781 | 2595 | 0 |

409 sold out: 0
429 by reason: rate_limited 0, waiting_room 0, waiting_room_unavailable 54, busy 0, upstream_unavailable 0, other 0
Orders: CONFIRMED 3211, CANCELLED 69, PAYING 3381, PENDING 0
Unexpected errors: 0. Idempotency mismatches: 0.

Oversell is not measured by k6. Check it in the database: npm run load:verify -- load-1798181631309
