-- Tomato Live: Initial PostgreSQL 16 Schema (v2.0)
-- Enforces assignment, capacity, payment, idempotency, and outbox invariants at the DB layer.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- Core Actors
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS restaurants (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  lat        DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng        DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customers (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS riders (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name               TEXT NOT NULL,
  capacity           INT NOT NULL DEFAULT 2 CHECK (capacity >= 1),
  active_order_count INT NOT NULL DEFAULT 0,
  is_online          BOOLEAN NOT NULL DEFAULT FALSE,
  last_lat           DOUBLE PRECISION CHECK (last_lat IS NULL OR (last_lat BETWEEN -90 AND 90)),
  last_lng           DOUBLE PRECISION CHECK (last_lng IS NULL OR (last_lng BETWEEN -180 AND 180)),
  last_ping_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_rider_capacity CHECK (active_order_count BETWEEN 0 AND capacity)
);

CREATE INDEX IF NOT EXISTS idx_riders_online_ping
  ON riders (is_online, last_ping_at)
  WHERE is_online = TRUE;

-- ---------------------------------------------------------------------------
-- Orders (money stored in integer minor units: total_cents BIGINT)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS orders (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      UUID NOT NULL REFERENCES customers(id),
  restaurant_id    UUID NOT NULL REFERENCES restaurants(id),
  rider_id         UUID REFERENCES riders(id),
  status           TEXT NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status   TEXT NOT NULL DEFAULT 'PENDING'
                   CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  total_cents      BIGINT NOT NULL CHECK (total_cents >= 0),
  currency         TEXT NOT NULL DEFAULT 'INR',
  pickup_lat       DOUBLE PRECISION NOT NULL CHECK (pickup_lat BETWEEN -90 AND 90),
  pickup_lng       DOUBLE PRECISION NOT NULL CHECK (pickup_lng BETWEEN -180 AND 180),
  dropoff_lat      DOUBLE PRECISION NOT NULL CHECK (dropoff_lat BETWEEN -90 AND 90),
  dropoff_lng      DOUBLE PRECISION NOT NULL CHECK (dropoff_lng BETWEEN -180 AND 180),
  items            JSONB NOT NULL DEFAULT '[]'::jsonb,
  batch_id         UUID,
  surge_multiplier NUMERIC(4, 2) NOT NULL DEFAULT 1.00,
  cancel_reason    TEXT,
  placed_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  accepted_at      TIMESTAMPTZ,
  ready_at         TIMESTAMPTZ,
  assigned_at      TIMESTAMPTZ,
  picked_up_at     TIMESTAMPTZ,
  delivered_at     TIMESTAMPTZ,
  cancelled_at     TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders (customer_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders (restaurant_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_rider_active
  ON orders (rider_id)
  WHERE status IN ('READY', 'PICKED_UP') AND rider_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_ready_unassigned
  ON orders (ready_at)
  WHERE status = 'READY' AND rider_id IS NULL;

-- ---------------------------------------------------------------------------
-- Immutable Order Audit Log
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_events (
  id          BIGSERIAL PRIMARY KEY,
  order_id    UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor_id    TEXT,
  actor_role  TEXT,
  event_type  TEXT NOT NULL DEFAULT 'STATUS_CHANGE',
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events (order_id, created_at ASC);

-- ---------------------------------------------------------------------------
-- Scoped Idempotency Keys
-- Two customers may legitimately reuse the same Idempotency-Key value.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS idempotency_keys (
  actor_id        TEXT NOT NULL,
  endpoint        TEXT NOT NULL,
  key             TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'IN_PROGRESS'
                  CHECK (state IN ('IN_PROGRESS', 'COMPLETED')),
  order_id        UUID REFERENCES orders(id),
  response_status INT,
  response_body   JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (actor_id, endpoint, key)
);

-- ---------------------------------------------------------------------------
-- Payment Events (Webhook Idempotency)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payment_events (
  event_id        TEXT PRIMARY KEY,
  order_id        UUID REFERENCES orders(id),
  event_type      TEXT NOT NULL,
  amount_cents    BIGINT,
  raw_payload     JSONB NOT NULL,
  signature_valid BOOLEAN NOT NULL,
  outcome         TEXT NOT NULL,
  processed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_events_order ON payment_events (order_id);

-- ---------------------------------------------------------------------------
-- Dispatch Offers (single-order core invariant enforced by partial unique indexes)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dispatch_offers (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id        UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id        UUID NOT NULL REFERENCES riders(id),
  status          TEXT NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'SUPERSEDED')),
  attempt_number  INT NOT NULL DEFAULT 1,
  distance_km     DOUBLE PRECISION,
  batch_order_ids UUID[],
  expires_at      TIMESTAMPTZ NOT NULL,
  responded_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_offers_one_pending_per_order
  ON dispatch_offers (order_id)
  WHERE status = 'PENDING';

CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_offers_one_accepted_per_order
  ON dispatch_offers (order_id)
  WHERE status = 'ACCEPTED';

CREATE INDEX IF NOT EXISTS idx_dispatch_offers_rider_pending
  ON dispatch_offers (rider_id, expires_at)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_dispatch_offers_expiry
  ON dispatch_offers (expires_at)
  WHERE status = 'PENDING';

-- ---------------------------------------------------------------------------
-- Transactional Outbox Events
-- Guarantees every READY transition & offer retry reaches BullMQ at least once.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS outbox_events (
  id              BIGSERIAL PRIMARY KEY,
  event_type      TEXT NOT NULL,
  aggregate_id    TEXT NOT NULL,
  payload         JSONB NOT NULL,
  dedupe_key      TEXT NOT NULL UNIQUE,
  publish_state   TEXT NOT NULL DEFAULT 'PENDING'
                  CHECK (publish_state IN ('PENDING', 'PROCESSING', 'PUBLISHED', 'FAILED')),
  attempts        INT NOT NULL DEFAULT 0,
  last_error      TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outbox_events_pending
  ON outbox_events (next_attempt_at, id)
  WHERE publish_state IN ('PENDING', 'FAILED');

-- ---------------------------------------------------------------------------
-- AI Support: Delay Classifications for Ops
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS delay_classifications (
  id          BIGSERIAL PRIMARY KEY,
  order_id    UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  reason_code TEXT NOT NULL,
  confidence  NUMERIC(4, 3) NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  explanation TEXT NOT NULL,
  evidence    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_delay_classifications_order
  ON delay_classifications (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_delay_classifications_reason
  ON delay_classifications (reason_code, created_at DESC);
