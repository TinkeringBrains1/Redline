# RedLine: Architecture

RedLine is a backend for food order dispatch: payment-gated order flow, rider assignment, live tracking over SSE and a Gemini-backed support assistant.

**Stack:** TypeScript, Fastify, PostgreSQL, Redis, BullMQ, Gemini API.

## 1. System diagram

```mermaid
flowchart LR
    C[Customer] --> API
    R[Restaurant] --> API
    D[Rider] --> API
    P[Payment provider] -->|HMAC-signed webhook| API

    subgraph App["Node.js process (PROCESS_ROLE=all)"]
        API[Fastify API]
        RL[Outbox relay]
        W[Dispatch worker]
    end

    API -->|transactions| PG[(PostgreSQL)]
    API -->|GEO, heartbeats| RD[(Redis)]
    RL -->|polls outbox every 250 ms| PG
    RL -->|enqueues jobs| Q[[BullMQ on Redis]]
    Q --> W
    W -->|offers, expiry| PG
    W -->|nearest riders| RD
    RD -->|Pub/Sub| API
    API -->|SSE| C
    API -->|function calling| G[Gemini]
```

The API, relay and worker are separate roles. `PROCESS_ROLE` runs them together (`all`) or separately (`api`, `relay`, `worker`).

**Current deployment:** one Docker web service on Render, PostgreSQL on Supabase, Redis on Redis Cloud, all on free tiers.

## 2. Core flows

### Order lifecycle

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED: restaurant, after payment
    ACCEPTED --> READY
    READY --> PICKED_UP: assigned rider
    PICKED_UP --> DELIVERED
    PLACED --> CANCELLED
    ACCEPTED --> CANCELLED
    READY --> CANCELLED
```

Admins can perform any legal transition. A successful payment does not auto-accept an order.

### Dispatch

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant A as API
    participant DB as PostgreSQL
    participant Rel as Relay
    participant W as Worker
    participant D as Rider

    R->>A: mark order READY
    A->>DB: status change + outbox row (one transaction)
    Rel->>DB: claim rows (FOR UPDATE SKIP LOCKED)
    Rel->>W: dispatch-order job
    W->>W: Redis GEO search, 5 / 10 / 15 km
    W->>DB: create PENDING offer + timeout outbox row
    D->>A: poll offers, accept
    A->>DB: lock rider, orders, offer, then assign
    Note over W,DB: No answer in 30 s: expire the offer, exclude that rider, retry
```

If no rider is available, the worker retries every 3 s. A reconciler runs every 5 s and re-emits dispatch for `READY` orders that have no live offer.

## 3. Data model

```mermaid
erDiagram
    customers ||--o{ orders : places
    restaurants ||--o{ orders : receives
    riders |o--o{ orders : delivers
    orders ||--o{ order_events : logs
    orders ||--o{ dispatch_offers : has
    riders ||--o{ dispatch_offers : receives
    orders |o--o{ payment_events : paid_by
    orders |o--o{ idempotency_keys : created_via
    orders ||--o{ delay_classifications : diagnosed_by
```

| Table | Purpose |
|---|---|
| `restaurants`, `customers` | Actors |
| `riders` | Capacity, active load, online state, last position |
| `orders` | Status, payment status, total, locations, items, timestamps |
| `order_events` | Append-only audit trail |
| `dispatch_offers` | One row per offer: `PENDING`, `ACCEPTED`, `REJECTED`, `EXPIRED`, `SUPERSEDED` |
| `idempotency_keys` | Keyed by actor, endpoint and key |
| `payment_events` | Keyed by provider event ID |
| `outbox_events` | Jobs waiting to reach BullMQ, keyed by a dedupe key |
| `delay_classifications` | Reason codes for delayed orders |

Money is stored as integer minor units (`total_cents`).

### Invariants

| Invariant | Enforced by |
|---|---|
| One pending and one accepted offer per order | Partial unique indexes |
| Rider load never exceeds capacity | `CHECK` constraint and row lock on accept |
| Two riders cannot win one order | `FOR UPDATE` on the order row |
| Accept does not deadlock with itself | Fixed lock order: rider, orders (sorted), offer |
| A payment event is applied once | Primary key on `event_id` |
| A retried order request creates one order | Idempotency key plus request hash |

## 4. Live tracking

Riders post their location. Redis holds the GEO index and a 60 s heartbeat, PostgreSQL holds the last known position, and updates are published on a per-order Pub/Sub channel. The SSE stream sends a full snapshot first, so a reconnecting client recovers its state. Browsers can use a short-lived, order-scoped token.

ETA is straight-line distance x 1.35, at the rider's speed clamped to 15–40 km/h (25 km/h by default).

## 5. AI support

Gemini answers through function calls for order status, dispatch history, rider ETA and delay classification, so facts come from the database. If Gemini is not configured or unreachable, a deterministic answer is built from the same data.

## 6. Security

- JWT auth with role and ownership checks.
- Payment webhooks need an HMAC-SHA256 signature over `<timestamp>.<raw body>`, within a 300 s window.
- `ENABLE_EVAL_HOOKS=true` exposes an unauthenticated endpoint that creates test actors. It exists for evaluation and must be off in real use.
- The default webhook secret is a public test value. Set a private one outside evaluation.

## 7. Trade-offs

| Decision | Why | Cost |
|---|---|---|
| Transactional outbox | A `READY` order is not lost if Redis is down | Polling adds delay and constant database traffic |
| PostgreSQL as source of truth, Redis for speed | Correctness does not depend on Redis data | Two stores to keep in step |
| Offers that riders accept, not forced assignment | Riders keep control | An unanswered offer holds the order for up to 30 s |
| Nearest valid rider wins | Simple and fast | Not globally optimal |
| SSE rather than WebSockets | Updates only flow one way | Each stream holds a Redis subscriber connection |
| All roles in one process | Fits one free instance | API and worker compete for CPU |
| Batching, surge and rate limiting behind flags | Core flow stays predictable | Off by default |

## 8. Known limitations

- The worker does not count a rider's pending offers, so one rider can be offered more orders than they can accept. Capacity still holds at accept time.
- An outbox row left in `PROCESSING` by a crash is never reclaimed. For a dispatch event this also stops the reconciler from retrying that order.
- Rejected payment webhooks (amount mismatch, unknown order) roll back their transaction, so no audit row is kept.
- Free-tier hosting limits CPU, Redis connections and throughput. It is for demonstration, not production load.
