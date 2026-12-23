CREATE SCHEMA identity; CREATE SCHEMA inventory; CREATE SCHEMA checkout;
CREATE SCHEMA catalog; CREATE SCHEMA payments; CREATE SCHEMA notification;

CREATE TABLE identity.users (id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE inventory.stock (
  store_id text, product_id text,
  seeded int NOT NULL CHECK (seeded >= 0),
  available int NOT NULL CHECK (available >= 0),
  version bigint NOT NULL DEFAULT 1,
  epoch int NOT NULL DEFAULT 1,
  PRIMARY KEY (store_id, product_id),
  CHECK (available <= seeded));

CREATE TABLE inventory.reservations (
  id uuid PRIMARY KEY, user_id uuid NOT NULL,
  store_id text NOT NULL, product_id text NOT NULL, epoch int NOT NULL,
  qty int NOT NULL CHECK (qty > 0),
  status text NOT NULL CHECK (status IN ('HELD','PAYING','CONFIRMED','RELEASED')),
  version int NOT NULL DEFAULT 1,
  order_id uuid,
  replaces_id uuid UNIQUE REFERENCES inventory.reservations(id),
  release_reason text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX reservations_expiry ON inventory.reservations (expires_at)
  WHERE status IN ('HELD','PAYING');

CREATE TABLE inventory.outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE, topic text NOT NULL, key text NOT NULL,
  envelope jsonb NOT NULL, published_at timestamptz);
CREATE INDEX inventory_outbox_pending ON inventory.outbox (id) WHERE published_at IS NULL;

CREATE TABLE checkout.prices (
  store_id text, product_id text, unit_price_paise bigint NOT NULL,
  PRIMARY KEY (store_id, product_id));

CREATE TABLE checkout.orders (
  id uuid PRIMARY KEY, user_id uuid NOT NULL,
  idempotency_key text NOT NULL, request_hash text NOT NULL,
  reservation_id uuid NOT NULL UNIQUE,
  store_id text, product_id text, qty int, amount_paise bigint,
  status text NOT NULL CHECK (status IN ('PENDING','PAYING','CONFIRMED','CANCELLED')),
  refund_status text CHECK (refund_status IN ('PENDING','DONE')),
  payment_id text, version int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key));

CREATE TABLE checkout.webhook_inbox (
  event_id text PRIMARY KEY, raw bytea NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz, attempts int NOT NULL DEFAULT 0, last_error text);

CREATE TABLE checkout.outbox (LIKE inventory.outbox INCLUDING ALL);

CREATE TABLE catalog.products (
  store_id text, product_id text, name text NOT NULL,
  available int NOT NULL, version bigint NOT NULL,
  PRIMARY KEY (store_id, product_id));

CREATE TABLE payments.payments (
  id text PRIMARY KEY, idempotency_key text NOT NULL UNIQUE,
  order_id uuid NOT NULL, amount_paise bigint NOT NULL,
  status text NOT NULL, refund_key text UNIQUE);

CREATE TABLE notification.inbox (event_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL DEFAULT now());

-- Each role sees its own schema and nothing else.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA identity TO svc_gateway;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA identity TO svc_gateway;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA identity TO svc_gateway;
ALTER DEFAULT PRIVILEGES IN SCHEMA identity GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO svc_gateway;
GRANT USAGE ON SCHEMA inventory TO svc_inventory;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA inventory TO svc_inventory;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA inventory TO svc_inventory;
ALTER DEFAULT PRIVILEGES IN SCHEMA inventory GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO svc_inventory;
GRANT USAGE ON SCHEMA checkout TO svc_checkout;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA checkout TO svc_checkout;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA checkout TO svc_checkout;
ALTER DEFAULT PRIVILEGES IN SCHEMA checkout GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO svc_checkout;
GRANT USAGE ON SCHEMA catalog TO svc_catalog;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA catalog TO svc_catalog;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA catalog TO svc_catalog;
ALTER DEFAULT PRIVILEGES IN SCHEMA catalog GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO svc_catalog;
GRANT USAGE ON SCHEMA payments TO svc_payments;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA payments TO svc_payments;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA payments TO svc_payments;
ALTER DEFAULT PRIVILEGES IN SCHEMA payments GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO svc_payments;
GRANT USAGE ON SCHEMA notification TO svc_notification;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA notification TO svc_notification;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA notification TO svc_notification;
ALTER DEFAULT PRIVILEGES IN SCHEMA notification GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO svc_notification;
