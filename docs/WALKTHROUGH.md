# Walkthrough

## 1. Consistency model

| Data | Guarantee | What enforces it |
|---|---|---|
| Stock and reservations | Strong | One SQL statement: `UPDATE ... WHERE available >= qty`, with `CHECK (available >= 0)`. The reservation and its event are written by the same statement |
| Order and payment | Saga | Each step is idempotent and guarded; a reconciler finishes what a crash leaves half done |
| Product list | Eventual | Events carry the absolute stock and a version, so late, repeated and out-of-order ones are harmless |
| Redis (sold-out flag, queue, limits) | A hint | It may turn a request away early. It never grants stock |

The invariant `available + held + paying + confirmed = seeded` is exported as a metric (`inventory_stock_drift_units`,
`inventory_oversold_units`) and checked with SQL after every load run.

Delivery is **at least once**. The outbox marks a row only after the broker acknowledges it, so a crash repeats events.
Consumers make repeats harmless: the read model compares versions, the notification worker has an inbox keyed by event id.
One limit: the notification worker records the id before it sends, so a crash in that instant loses one notification
instead of sending it twice.

## 2. The hardest race: a worker that no longer owns its order

An order is moved by one worker at a time, which holds a 30 s lease on it. A webhook, the reconciler and the original
request can all want the same order.

The failure: worker A takes the lease and calls Inventory, which is slow. The lease runs out. Worker B takes the order.
A's call returns, and A writes a status change based on what it read before B started, or frees the lease B now holds.
Checking "is this order leased?" does not help, because it is: by B.

The fix: the time the lease runs out is also the proof of holding it. Every write by a holder includes
`AND locked_until = <my value>`. A worker that lost the lease changes nothing, fails, and the event is retried.
The value is cut to whole milliseconds, because a JavaScript `Date` cannot carry Postgres's microseconds back.

How it was found: by re-reading the saga while cutting its round trips to the database, not from a failure in a run.
The test `a worker that lost its lease can neither move the order nor free it for others` forces it.

## 3. Why Redpanda

The design needs order per product, several independent consumers, and rebuilding the read model from history.

| Broker | Order per key | Replay old events | For this system |
|---|---|---|---|
| Redpanda (Kafka API) | Yes, by partition | Yes; a compacted topic keeps the latest state of every key | Chosen. One binary, runs in Compose |
| RabbitMQ (queues) | Per queue, weakened by redelivery and competing consumers | No: acknowledged messages are gone (its Streams feature is different) | Replay would need our own event store |
| Redis Streams | Per stream | Until trimmed; durability depends on Redis persistence settings | Would tie the event log to the cache that is allowed to fail |
| SQS (FIFO) | Per message group | No; messages are deleted once processed and kept 14 days at most | Also needs AWS to run locally |

The costs: partition counts cannot change while ordering matters, and one broker on one disk is a single point of
failure. Orders still succeed while it is down, because events wait in the outbox.

## 4. What breaks first at 10x

**Measured** ([LOAD_TEST.md](LOAD_TEST.md)): CPU. On a 2 vCPU server, 100 arrivals/s held and 150 did not, with the
processors 91-100% busy. The first thing to do is more cores, then separate machines for the database, the services and
monitoring. That this raises the limit in proportion is **untested**.

**Expected next, not measured:**

1. One hot product is one Postgres row. Every reserve of it waits for the previous commit. Options: split the stock into
   several rows (buckets) per product, at the cost of harder sold-out handling.
2. One relay per outbox publishes in order. It would need one relay per key range.
3. One Redis holds limits, queues and flags. A missed 200 ms deadline already showed up as `waiting_room_unavailable`
   when the CPU was full.
4. The read model fell about 3,000 messages behind in the server run. It now writes each product once per batch
   instead of once per event; that change has only been load tested at 100 arrivals/s.

## 5. Things to show

```powershell
npm run up
npm run race      # 500 shoppers, 100 units: exactly 100 get one
npm run flow      # 20 orders, and the product list catching up
npm run chaos     # kills both consumers mid-flow, then checks nothing was lost or done twice
npm run dlq poison; npm run dlq list
```

The demo UI is at `https://localhost` (or `http://127.0.0.1:3000`). The dashboard is at `http://127.0.0.1:3030`.

For "why did checkout errors spike at 20:03?", ask the MCP client (setup in the [README](../README.md)). To have something
to ask about, stop the payment provider (`docker compose stop payment-mock`), run `npm run load:smoke`, then
`docker compose start payment-mock` and ask about that minute. [AI_OPS_EXAMPLE.md](AI_OPS_EXAMPLE.md) is one such question
answered from this data.

## 6. Dead letters

A consumer sets a message aside only when the message itself is at fault: it does not parse, fails its schema, or
Postgres refuses the data. A database or broker outage is retried instead, so it cannot drain a topic into the queue.
Set-aside messages go to `blinkut.dead-letters` ([schema](events/dead-letter.schema.json)), are counted in
`dead_letters_total`, and are replayed with `npm run dlq replay` after a fix. Replay runs the consumer's own handler rather
than publishing to the original topic, where an old stock event would displace newer state. The topic has the broker's
default retention, so letters do not wait forever.
