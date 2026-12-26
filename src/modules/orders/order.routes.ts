import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, requireRoles } from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import { parseAmountToCents } from '../../common/money.js';
import { withTransaction } from '../../db/pool.js';
import {
  orderEventsChannel,
  serializeOrder,
  type OrderEventRow,
  type OrderRow,
} from './order.repository.js';
import { authorizeTransition, isLegalTransition, type OrderStatus } from './order.state.js';

const orderItemSchema = z.object({
  name: z.string().min(1).max(200),
  qty: z.number().int().positive().max(100),
  price: z.union([z.number().nonnegative(), z.string()]).optional(),
  price_cents: z.number().int().nonnegative().optional(),
});

const createOrderSchema = z
  .object({
    restaurant_id: z.string().uuid(),
    items: z.array(orderItemSchema).optional().default([]),
    total: z.union([z.number().nonnegative(), z.string()]).optional(),
    total_cents: z.number().int().nonnegative().optional(),
    currency: z.string().length(3).optional().default('INR'),
    dropoff: z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      })
      .optional(),
    dropoff_lat: z.number().min(-90).max(90).optional(),
    dropoff_lng: z.number().min(-180).max(180).optional(),
  })
  .refine(
    (v) =>
      v.total_cents !== undefined ||
      v.total !== undefined ||
      (v.items.length > 0 &&
        v.items.every((item) => item.price_cents !== undefined || item.price !== undefined)),
    { message: 'Provide total_cents, total, or items where every item has a price' },
  );

const statusTransitionSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(500).optional(),
});

const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
}

function hashRequestPayload(payload: unknown): string {
  return createHash('sha256').update(canonicalize(payload)).digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function registerOrderRoutes(app: FastifyInstance): Promise<void> {
  // -------------------------------------------------------------------------
  // POST /api/orders — scoped idempotent order creation
  // -------------------------------------------------------------------------
  app.post(
    '/api/orders',
    {
      preHandler: [requireRoles('customer', 'admin')],
      schema: {
        tags: ['Orders'],
        summary: 'Create an order idempotently (requires Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const rawKey = request.headers['idempotency-key'];
      const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!idempotencyKey || idempotencyKey.length > 256) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'Missing or invalid Idempotency-Key header (1..256 characters required)',
        );
      }

      const body = createOrderSchema.parse(request.body);

      // Compute exact minor-unit total
      let totalCents: bigint;
      if (body.total_cents !== undefined) {
        totalCents = BigInt(body.total_cents);
      } else if (body.total !== undefined) {
        totalCents = parseAmountToCents(body.total);
      } else {
        totalCents = body.items.reduce((sum, item) => {
          if (item.price_cents !== undefined) {
            return sum + BigInt(item.price_cents) * BigInt(item.qty);
          }
          if (item.price !== undefined) {
            return sum + parseAmountToCents(item.price) * BigInt(item.qty);
          }
          return sum;
        }, 0n);
      }

      const actorId = request.user.sub;
      const endpoint = 'POST /api/orders';
      const canonicalPayload = {
        restaurant_id: body.restaurant_id,
        total_cents: totalCents.toString(),
        currency: body.currency.toUpperCase(),
        items: body.items,
        dropoff_lat: body.dropoff?.lat ?? body.dropoff_lat ?? null,
        dropoff_lng: body.dropoff?.lng ?? body.dropoff_lng ?? null,
      };
      const requestHash = hashRequestPayload(canonicalPayload);

      // Reserve idempotency row or inspect existing entry
      const result = await executeWithIdempotency(
        app,
        actorId,
        endpoint,
        idempotencyKey,
        requestHash,
        async () => {
          // Verify customer and restaurant exist
          const customerId = request.user.role === 'customer' ? actorId : actorId;
          return withTransaction(app.db, async (client) => {
            // Re-lock our in-progress idempotency row inside this transaction
            const idemLock = await client.query<{ state: string; request_hash: string }>(
              `SELECT state, request_hash FROM idempotency_keys
               WHERE actor_id = $1 AND endpoint = $2 AND key = $3
               FOR UPDATE`,
              [actorId, endpoint, idempotencyKey],
            );
            if (!idemLock.rowCount || idemLock.rowCount === 0) {
              throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Idempotency reservation lost; retry');
            }
            if (idemLock.rows[0].request_hash !== requestHash) {
              throw new AppError(
                409,
                'IDEMPOTENCY_CONFLICT',
                'Idempotency-Key was already used with a different request payload',
              );
            }

            const restaurantRes = await client.query<{ id: string; lat: number; lng: number }>(
              'SELECT id, lat, lng FROM restaurants WHERE id = $1',
              [body.restaurant_id],
            );
            if (!restaurantRes.rowCount || restaurantRes.rowCount === 0) {
              throw new AppError(404, 'NOT_FOUND', `Restaurant ${body.restaurant_id} not found`);
            }
            const restaurant = restaurantRes.rows[0];

            const customerRes = await client.query<{ id: string }>(
              'SELECT id FROM customers WHERE id = $1',
              [customerId],
            );
            if (!customerRes.rowCount || customerRes.rowCount === 0) {
              throw new AppError(404, 'NOT_FOUND', `Customer ${customerId} not found`);
            }

            const dropoffLat = body.dropoff?.lat ?? body.dropoff_lat ?? restaurant.lat + 0.01;
            const dropoffLng = body.dropoff?.lng ?? body.dropoff_lng ?? restaurant.lng + 0.01;

            const orderRes = await client.query<OrderRow>(
              `INSERT INTO orders (
                 customer_id, restaurant_id, status, payment_status,
                 total_cents, currency, pickup_lat, pickup_lng,
                 dropoff_lat, dropoff_lng, items
               )
               VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4, $5, $6, $7, $8, $9::jsonb)
               RETURNING *`,
              [
                customerId,
                restaurant.id,
                totalCents.toString(),
                body.currency.toUpperCase(),
                restaurant.lat,
                restaurant.lng,
                dropoffLat,
                dropoffLng,
                JSON.stringify(body.items),
              ],
            );
            const order = orderRes.rows[0];

            await client.query(
              `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
               VALUES ($1, NULL, 'PLACED', $2, $3, 'ORDER_CREATED', $4::jsonb)`,
              [
                order.id,
                actorId,
                request.user.role,
                JSON.stringify({ total_cents: Number(totalCents), idempotency_key: idempotencyKey }),
              ],
            );

            const responseBody = serializeOrder(order);
            const responseStatus = 201;

            await client.query(
              `UPDATE idempotency_keys
               SET state = 'COMPLETED',
                   order_id = $4,
                   response_status = $5,
                   response_body = $6::jsonb,
                   updated_at = NOW()
               WHERE actor_id = $1 AND endpoint = $2 AND key = $3`,
              [
                actorId,
                endpoint,
                idempotencyKey,
                order.id,
                responseStatus,
                JSON.stringify(responseBody),
              ],
            );

            return { statusCode: responseStatus, body: responseBody };
          });
        },
      );

      if (result.replayed) {
        reply.header('X-Idempotent-Replay', 'true');
      }
      return reply.code(result.statusCode).send(result.body);
    },
  );

  // -------------------------------------------------------------------------
  // GET /api/orders/:id — order detail with audit trail
  // -------------------------------------------------------------------------
  app.get(
    '/api/orders/:id',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Get order details (includes id, status, total, and event audit log)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id } = orderIdParamsSchema.parse(request.params);
      const orderRes = await app.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
      if (!orderRes.rowCount || orderRes.rowCount === 0) {
        throw new AppError(404, 'NOT_FOUND', `Order ${id} not found`);
      }
      const order = orderRes.rows[0];

      const { sub: actorId, role } = request.user;
      const authorized =
        role === 'admin' ||
        (role === 'customer' && order.customer_id === actorId) ||
        (role === 'restaurant' && order.restaurant_id === actorId) ||
        (role === 'rider' && order.rider_id === actorId);

      if (!authorized) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
      }

      const eventsRes = await app.db.query<OrderEventRow>(
        'SELECT * FROM order_events WHERE order_id = $1 ORDER BY created_at ASC, id ASC',
        [id],
      );

      return reply.code(200).send(serializeOrder(order, eventsRes.rows));
    },
  );

  // -------------------------------------------------------------------------
  // POST /api/orders/:id/status — strict payment-gated state machine + outbox
  // -------------------------------------------------------------------------
  app.post(
    '/api/orders/:id/status',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Transition order status (READY writes dispatch outbox event atomically)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id } = orderIdParamsSchema.parse(request.params);
      const body = statusTransitionSchema.parse(request.body);
      const targetStatus: OrderStatus = body.status;
      const { sub: actorId, role } = request.user;

      const updatedOrder = await withTransaction(app.db, async (client) => {
        // Pre-read rider_id so we can lock riders -> offers -> orders consistently (deadlock-free)
        const peekRes = await client.query<{ rider_id: string | null }>(
          'SELECT rider_id FROM orders WHERE id = $1',
          [id],
        );
        if (!peekRes.rowCount || peekRes.rowCount === 0) {
          throw new AppError(404, 'NOT_FOUND', `Order ${id} not found`);
        }
        const peekRiderId = peekRes.rows[0].rider_id;

        if (peekRiderId && (targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED')) {
          await client.query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [peekRiderId]);
        }

        const orderRes = await client.query<OrderRow>(
          'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
          [id],
        );
        if (!orderRes.rowCount || orderRes.rowCount === 0) {
          throw new AppError(404, 'NOT_FOUND', `Order ${id} not found`);
        }
        const order = orderRes.rows[0];

        if (!isLegalTransition(order.status, targetStatus)) {
          throw new AppError(
            409,
            'INVALID_STATE_TRANSITION',
            `Cannot transition order from ${order.status} to ${targetStatus}`,
            { from: order.status, to: targetStatus },
          );
        }

        const authResult = authorizeTransition({
          from: order.status,
          to: targetStatus,
          role,
          actorId,
          customerId: order.customer_id,
          restaurantId: order.restaurant_id,
          riderId: order.rider_id,
        });
        if (!authResult.allowed) {
          throw new AppError(403, 'FORBIDDEN', authResult.reason ?? 'Forbidden status transition');
        }

        // M6: Payment gate before restaurant acceptance
        if (targetStatus === 'ACCEPTED' && order.payment_status !== 'SUCCEEDED') {
          throw new AppError(
            409,
            'PAYMENT_REQUIRED',
            'Order cannot be accepted until payment succeeds',
            { payment_status: order.payment_status },
          );
        }

        // Build timestamp update column
        const timestampCol =
          targetStatus === 'ACCEPTED'
            ? 'accepted_at'
            : targetStatus === 'READY'
              ? 'ready_at'
              : targetStatus === 'PICKED_UP'
                ? 'picked_up_at'
                : targetStatus === 'DELIVERED'
                  ? 'delivered_at'
                  : 'cancelled_at';

        const updateRes = await client.query<OrderRow>(
          `UPDATE orders
           SET status = $2,
               ${timestampCol} = NOW(),
               cancel_reason = CASE WHEN $2 = 'CANCELLED' THEN COALESCE($3, cancel_reason) ELSE cancel_reason END,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [id, targetStatus, body.reason ?? null],
        );
        const updated = updateRes.rows[0];

        // On CANCELLED: supersede any pending offer
        if (targetStatus === 'CANCELLED') {
          await client.query(
            `UPDATE dispatch_offers
             SET status = 'SUPERSEDED', responded_at = NOW()
             WHERE order_id = $1 AND status = 'PENDING'`,
            [id],
          );
        }

        // Release rider capacity atomically on DELIVERED or CANCELLED when rider was assigned
        if (order.rider_id && (targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED')) {
          await client.query(
            `UPDATE riders
             SET active_order_count = GREATEST(active_order_count - 1, 0)
             WHERE id = $1`,
            [order.rider_id],
          );
        }

        // Audit log
        await client.query(
          `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
           VALUES ($1, $2, $3, $4, $5, 'STATUS_CHANGE', $6::jsonb)`,
          [
            id,
            order.status,
            targetStatus,
            actorId,
            role,
            JSON.stringify(body.reason ? { reason: body.reason } : {}),
          ],
        );

        // Transactional Outbox: READY atomically enqueues dispatch event
        if (targetStatus === 'READY') {
          const dedupeKey = `dispatch:${id}:1`;
          await client.query(
            `INSERT INTO outbox_events (event_type, aggregate_id, payload, dedupe_key)
             VALUES ('DISPATCH_ORDER', $1, $2::jsonb, $3)
             ON CONFLICT (dedupe_key) DO NOTHING`,
            [
              id,
              JSON.stringify({
                order_id: id,
                attempt: 1,
                excluded_rider_ids: [],
                radius_km: app.env.DISPATCH_INITIAL_RADIUS_KM,
              }),
              dedupeKey,
            ],
          );
        }

        return updated;
      });

      // Best-effort real-time fanout to SSE tracking subscribers
      await app.redis.command
        .publish(
          orderEventsChannel(id),
          JSON.stringify({
            type: 'status',
            order_id: id,
            status: updatedOrder.status,
            rider_id: updatedOrder.rider_id,
            ts: new Date().toISOString(),
          }),
        )
        .catch(() => {
          // Non-fatal: SSE reconnect always sends fresh snapshot
        });

      return reply.code(200).send(serializeOrder(updatedOrder));
    },
  );
}

interface IdempotencyResult {
  statusCode: number;
  body: unknown;
  replayed: boolean;
}

async function executeWithIdempotency(
  app: FastifyInstance,
  actorId: string,
  endpoint: string,
  key: string,
  requestHash: string,
  execute: () => Promise<{ statusCode: number; body: unknown }>,
): Promise<IdempotencyResult> {
  // Attempt to claim the key
  const claimRes = await app.db.query(
    `INSERT INTO idempotency_keys (actor_id, endpoint, key, request_hash, state)
     VALUES ($1, $2, $3, $4, 'IN_PROGRESS')
     ON CONFLICT (actor_id, endpoint, key) DO NOTHING`,
    [actorId, endpoint, key, requestHash],
  );

  if (claimRes.rowCount && claimRes.rowCount > 0) {
    try {
      const outcome = await execute();
      return { ...outcome, replayed: false };
    } catch (err) {
      // Clean up unfinished reservation on failure so retries can succeed cleanly
      await app.db
        .query(
          `DELETE FROM idempotency_keys
           WHERE actor_id = $1 AND endpoint = $2 AND key = $3 AND state = 'IN_PROGRESS'`,
          [actorId, endpoint, key],
        )
        .catch(() => {});
      throw err;
    }
  }

  // Key already exists — wait briefly if another concurrent request is finishing
  for (let attempt = 0; attempt < 8; attempt++) {
    const existingRes = await app.db.query<{
      state: 'IN_PROGRESS' | 'COMPLETED';
      request_hash: string;
      response_status: number | null;
      response_body: unknown;
    }>(
      `SELECT state, request_hash, response_status, response_body
       FROM idempotency_keys
       WHERE actor_id = $1 AND endpoint = $2 AND key = $3`,
      [actorId, endpoint, key],
    );

    if (!existingRes.rowCount || existingRes.rowCount === 0) {
      // Previous owner rolled back and deleted its reservation; retry once
      return executeWithIdempotency(app, actorId, endpoint, key, requestHash, execute);
    }

    const row = existingRes.rows[0];
    if (row.request_hash !== requestHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Idempotency-Key was already used with a different request payload',
      );
    }

    if (row.state === 'COMPLETED' && row.response_status !== null) {
      return {
        statusCode: row.response_status,
        body: row.response_body,
        replayed: true,
      };
    }

    await sleep(50);
  }

  throw new AppError(
    409,
    'IDEMPOTENCY_IN_PROGRESS',
    'A request with this Idempotency-Key is still in progress',
  );
}
