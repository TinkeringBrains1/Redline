# RedLine API: Order Dispatch & Live Tracking Backend

Payment-gated order flow, rider dispatch, live tracking over SSE and a Gemini-backed support assistant.

- **Live API:** https://redline-j88s.onrender.com
- **API docs:** https://redline-j88s.onrender.com/docs
- **Health:** https://redline-j88s.onrender.com/health
- **Design:** [ARCHITECTURE.md](./ARCHITECTURE.md)

Hosted on free tiers, so it has limited CPU and throughput. A sleeping instance takes about a minute to wake.

## Setup

Requires Node.js 22+ and Docker.

### Everything in Docker

```bash
docker compose up --build
```

### Local development

```bash
cp .env.example .env
docker compose up -d postgres redis
npm install
npm run migrate
npm run dev
```

The API runs on `http://localhost:3000`, with docs at `/docs`.

### Tests and simulator

```bash
npm run migrate
npm test
```

**Tests wipe the database and flush Redis. Never point them at a deployed environment.**

The simulator runs 200 orders and 100 riders by default. Against the live free-tier deployment, keep it small:

```bash
SIM_BASE_URL=https://redline-j88s.onrender.com \
SIM_ORDERS=5 SIM_RIDERS=5 SIM_RESTAURANTS=2 \
npm run simulate
```

## .env.example

Copy [`.env.example`](./.env.example) to `.env`. Never commit `.env`.

## Test logins

There are no usernames or passwords. Create test users and get their tokens:

```bash
curl -X POST https://redline-j88s.onrender.com/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"customers":1,"restaurants":1,"riders":2,"near":{"lat":12.9716,"lng":77.5946}}'
```

The response holds an `id` and `token` for each customer, restaurant and rider. Send `Authorization: Bearer <token>`, or paste the token into **Authorize** on `/docs`.

This needs `ENABLE_EVAL_HOOKS=true`.

## Required Environment Variables

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | `postgres://tomato:tomato@localhost:5433/tomato_live` | PostgreSQL connection URL (Compose exposes PostgreSQL on host port 5433) |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL |
| `JWT_SECRET` | dev secret (min 16 chars) | HS256 JWT signing secret |
| `ENABLE_EVAL_HOOKS` | `true` | Mounts unauthenticated `POST /api/eval/actors` |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Secret for HMAC-SHA256 `X-Signature` verification |
| `GEMINI_API_KEY` | empty | Gemini API key for `POST /api/support/ask` (deterministic fallback when empty) |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Gemini model name |
| `OFFER_TIMEOUT_MS` | `30000` | Dispatch offer timeout before retrying next rider |
| `RIDER_HEARTBEAT_TTL_SECONDS` | `60` | Silence window before rider goes offline |
| `ENABLE_BATCHING` | `false` | Bonus: batch 2 compatible `READY` orders onto 1 rider |
| `ENABLE_SURGE` | `false` | Bonus: surge-aware demand/supply multiplier & rider scoring |
| `ENABLE_RATE_LIMITING` | `false` | Bonus: Redis Lua sliding-window rate limiter |

`PROCESS_ROLE` (`all`, `api`, `relay`, `worker`) selects which parts run in a process.

## API Contract

- `POST /api/orders` — Requires `Idempotency-Key` header + customer JWT. Returns `id`, `status`, `total`, `total_cents`.
- `GET /api/orders/:id` — Order detail with `id`, `status`, `total`, and immutable `events` log.
- `POST /api/orders/:id/status` — Strict state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus `CANCELLED`). `ACCEPTED` requires `payment_status = SUCCEEDED`. `READY` atomically inserts a dispatch event into `outbox_events`.
- `POST /api/payments/webhook` — Verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` over exact raw request bytes. Deduplicates by `id`.
- `POST /api/riders/:id/location` — Ingests GPS ping, refreshes 60s heartbeat, updates Redis GEO, and publishes live ETA to active orders.
- `GET /api/riders/:id/offers` — Returns `{ "offers": [{ "offer_id", "order_id" }] }`.
- `POST /api/riders/:id/offers/:offerId/accept` — Race-safe transaction locking `riders → orders → dispatch_offers`.
- `POST /api/orders/:id/tracking-token` — Mints a short-lived, order-scoped token for browser `EventSource`.
- `GET /api/orders/:id/track` — SSE stream (`event: snapshot`, `status`, `assigned`, `location`, `payment`, and 15s `: keep-alive` comments). Accepts `Authorization: Bearer <jwt>` or `?token=<trackingToken>`.
- `POST /api/support/ask` — Gemini tool-calling assistant grounded in real order data; persists delay classification to `delay_classifications`.
- `GET /api/ops/delays` — Admin summary of persisted delay classifications.
- `GET /api/ops/surge` — Admin live surge snapshot for a coordinate (`?lat=&lng=`).
- `POST /api/eval/actors` — Mounted when `ENABLE_EVAL_HOOKS=true`.

## Feature status

| Feature | Status |
|---|---|
| Order state machine and idempotent creation | Done, tested |
| Signed payment webhooks | Done, tested |
| Race-safe dispatch and capacity limits | Done, tested; simulator run on live deployment |
| Live tracking (SSE) | Implemented; access control tested, stream not covered |
| AI support, deterministic fallback | Done, tested |
| AI support with live Gemini | Implemented, not covered by automated tests |
| Batching, surge | Done, tested, off by default |
| Rate limiting | Done, tested, off by default |

Local test run: 13 of 13 passing.

Live simulator run (5 orders, 5 riders): all delivered, 0 double assignments, 0 capacity violations. Dispatch latency was about 16 s at p50 and 27 s at p95, which is slow and still under investigation.

Known limitations are listed in [ARCHITECTURE.md](./ARCHITECTURE.md#8-known-limitations).

## AI usage log

### In the product

| Model | Use | Guardrails |
|---|---|---|
| Google Gemini | Answers order support questions through function calls | Reads order data from the database, checks status claims, falls back without the API |
