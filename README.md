# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for high-frequency order dispatch, payment-gated fulfilment, real-time SSE tracking, and Gemini-grounded AI support. Designed for **50,000 orders/day** in a single city with strict database-level concurrency invariants.

## Architecture

- **API Server** (`PROCESS_ROLE=api` or `all`): Fastify 5, TypeScript, Zod validation, JWT/RBAC, OpenAPI 3.1 docs at `/docs`, consistent `{ error: { code, message, details, request_id } }` envelope.
- **PostgreSQL 16**: Source of truth with integer minor units (`total_cents BIGINT`), rider capacity `CHECK (active_order_count BETWEEN 0 AND capacity)`, scoped idempotency keys (`PRIMARY KEY (actor_id, endpoint, key)`), unique payment events (`event_id`), partial unique indexes preventing duplicate pending/accepted offers per order, and transactional `outbox_events`.
- **Outbox Relay** (`PROCESS_ROLE=relay` or `all`): Claims `outbox_events` using `FOR UPDATE SKIP LOCKED`, publishes to BullMQ with deterministic `jobId`, and periodically reconciles `READY` unassigned orders.
- **Async Dispatch Worker** (`PROCESS_ROLE=worker` or `all`): BullMQ consumer executing over-fetched Redis `GEOSEARCH` with heartbeat verification, single-offer creation, 30s durable offer timeouts, and 10s offline rider sweeps.
- **Redis 7**: `GEOADD`/`GEOSEARCH`, 60s heartbeat TTL keys (`rider:online:<id>`), Pub/Sub (`order:<id>:events`), BullMQ queues, and optional Lua sliding-window rate limiter.
- **AI Support (Gemini API only)**: `POST /api/support/ask` runs read-only tools (`get_order_status`, `get_dispatch_history`, `get_rider_eta`, `classify_delay_reason`) against Postgres/Redis with status-hallucination guardrails and deterministic fallback when `GEMINI_API_KEY` is unset.

## Quick Start

```bash
# 1. Start PostgreSQL 16, Redis 7, and Tomato Live
cp .env.example .env
docker compose up --build

# API:     http://localhost:3000
# OpenAPI: http://localhost:3000/docs
# Health:  http://localhost:3000/health
```

### Local Development (Postgres & Redis in Docker)

```bash
docker compose up -d postgres redis
npm install
npm run migrate
npm run dev
```

### Separate Process Roles (Optional)

```bash
npm run start:api     # HTTP + SSE gateway
npm run start:relay   # Transactional outbox relay
npm run start:worker  # BullMQ dispatch worker + offline sweep
```

## Required Environment Variables

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | `postgres://tomato:tomato@localhost:5433/tomato_live` | PostgreSQL connection URL (Compose exposes PostgreSQL on host port 5433) |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL |
| `JWT_SECRET` | dev secret (min 16 chars) | HS256 JWT signing secret |
| `ENABLE_EVAL_HOOKS` | `true` | Mounts unauthenticated `POST /api/eval/actors` |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Secret for HMAC-SHA256 `X-Signature` verification |
| `GEMINI_API_KEY` | empty | Gemini API key for `POST /api/support/ask` (deterministic fallback when empty) |
| `GEMINI_MODEL` | `gemini-2.0-flash` | Gemini model name |
| `OFFER_TIMEOUT_MS` | `30000` | Dispatch offer timeout before retrying next rider |
| `RIDER_HEARTBEAT_TTL_SECONDS` | `60` | Silence window before rider goes offline |
| `ENABLE_BATCHING` | `false` | Bonus: batch 2 compatible `READY` orders onto 1 rider |
| `ENABLE_SURGE` | `false` | Bonus: surge-aware demand/supply multiplier & rider scoring |
| `ENABLE_RATE_LIMITING` | `false` | Bonus: Redis Lua sliding-window rate limiter |

## API Contract

- `POST /api/orders` — Requires `Idempotency-Key` header + customer JWT. Returns `id`, `status`, `total`, `total_cents`.
- `GET /api/orders/:id` — Order detail with `id`, `status`, `total`, and immutable `events` log.
- `POST /api/orders/:id/status` — Strict state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus `CANCELLED`). `ACCEPTED` requires `payment_status = SUCCEEDED`. `READY` atomically inserts a dispatch event into `outbox_events`.
- `POST /api/payments/webhook` — Verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` over exact raw request bytes. Deduplicates by `id`.
- `POST /api/riders/:id/location` — Ingests GPS ping, refreshes 60s heartbeat, updates Redis GEO, and publishes live ETA to active orders.
- `GET /api/riders/:id/offers` — Returns `{ "offers": [{ "offer_id", "order_id" }] }`.
- `POST /api/riders/:id/offers/:offerId/accept` — Race-safe transaction locking `riders → dispatch_offers → orders`.
- `POST /api/orders/:id/tracking-token` — Mints a short-lived, order-scoped token for browser `EventSource`.
- `GET /api/orders/:id/track` — SSE stream (`event: snapshot`, `status`, `assigned`, `location`, `payment`, and 15s `: keep-alive` comments). Accepts `Authorization: Bearer <jwt>` or `?token=<trackingToken>`.
- `POST /api/support/ask` — Gemini tool-calling assistant grounded in real order data; persists delay classification to `delay_classifications`.
- `GET /api/ops/delays` — Admin summary of persisted delay classifications.
- `GET /api/ops/surge` — Admin live surge snapshot for a coordinate (`?lat=&lng=`).
- `POST /api/eval/actors` — Mounted when `ENABLE_EVAL_HOOKS=true`.

## Testing & Simulator

Ensure PostgreSQL and Redis are running and migrated first:

```bash
npm run migrate
npm test                # Integration & dispatch-race tests (Vitest, real Postgres + Redis)
npm run simulate        # 200 orders + 100 moving riders simulator
```

## Feature-Gated Bonuses

All three bonus features are isolated behind environment flags and default to `false`:
1. **`ENABLE_BATCHING=true`**: Batches 2 nearby `READY` orders (pickup ≤ 1.0 km, detour ≤ 2.5 km) onto a rider with `capacity - active_order_count >= 2`.
2. **`ENABLE_SURGE=true`**: Computes zone demand/supply multiplier (`1.0x`–`2.0x`), stores `orders.surge_multiplier`, and scores riders by distance + utilization penalty.
3. **`ENABLE_RATE_LIMITING=true`**: Atomic Redis Lua sliding-window limiter returning `429 RATE_LIMITED` with `Retry-After` headers. Exempts `/api/eval/actors`, `/api/payments/webhook`, `/health`, and `/docs`.
