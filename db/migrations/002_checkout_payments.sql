ALTER TABLE checkout.orders
  ADD COLUMN correlation_id text NOT NULL DEFAULT '',
  ADD COLUMN cancel_reason text,
  ADD COLUMN locked_until timestamptz,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX orders_unfinished ON checkout.orders (updated_at)
  WHERE status IN ('PENDING', 'PAYING') OR refund_status = 'PENDING';

ALTER TABLE checkout.webhook_inbox ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX webhook_inbox_pending ON checkout.webhook_inbox (next_attempt_at) WHERE processed_at IS NULL;

ALTER TABLE payments.payments
  ADD COLUMN outcome text NOT NULL DEFAULT 'succeeded',
  ADD COLUMN settle_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN correlation_id text NOT NULL DEFAULT '';
CREATE INDEX payments_by_order ON payments.payments (order_id);
CREATE INDEX payments_unsettled ON payments.payments (settle_at) WHERE status = 'pending';

CREATE TABLE payments.deliveries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id text NOT NULL REFERENCES payments.payments(id) ON DELETE CASCADE,
  body text NOT NULL,
  correlation_id text NOT NULL,
  due_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0,
  delivered_at timestamptz);
CREATE INDEX deliveries_pending ON payments.deliveries (due_at) WHERE delivered_at IS NULL;
