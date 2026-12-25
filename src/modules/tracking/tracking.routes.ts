import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  authenticate,
  signTrackingToken,
  type AuthTokenPayload,
} from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import { estimateEtaSeconds, REDIS_KEYS } from '../../common/geo.js';
import { orderEventsChannel, type OrderRow } from '../orders/order.repository.js';

const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const trackQuerySchema = z.object({
  token: z.string().optional(),
});

function isAuthorizedForOrder(user: AuthTokenPayload, order: OrderRow): boolean {
  if (user.scope === 'tracking' && user.order_id !== order.id) {
    return false;
  }
  if (user.role === 'admin') return true;
  if (user.role === 'customer' && order.customer_id === user.sub) return true;
  if (user.role === 'restaurant' && order.restaurant_id === user.sub) return true;
  if (user.role === 'rider' && order.rider_id === user.sub) return true;
  return false;
}

function writeSseEvent(
  raw: NodeJS.WritableStream,
  eventName: string,
  data: Record<string, unknown>,
): void {
  raw.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function registerTrackingRoutes(app: FastifyInstance): Promise<void> {
  // -------------------------------------------------------------------------
  // POST /api/orders/:id/tracking-token — short-lived order-scoped EventSource token
  // -------------------------------------------------------------------------
  app.post(
    '/api/orders/:id/tracking-token',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Tracking'],
        summary: 'Mint a short-lived order-scoped tracking token for browser EventSource',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id } = orderIdParamsSchema.parse(request.params);
      const orderRes = await app.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
      if (!orderRes.rowCount || orderRes.rowCount === 0) {
        throw new AppError(404, 'NOT_FOUND', `Order ${id} not found`);
      }
      if (!isAuthorizedForOrder(request.user, orderRes.rows[0])) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to track this order');
      }

      const ttl = app.env.TRACKING_TOKEN_TTL_SECONDS;
      const trackingToken = signTrackingToken(app, request.user.sub, request.user.role, id, ttl);

      return reply.code(200).send({
        token: trackingToken,
        order_id: id,
        expires_in_seconds: ttl,
      });
    },
  );

  // -------------------------------------------------------------------------
  // GET /api/orders/:id/track — real-time SSE tracking stream
  // -------------------------------------------------------------------------
  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to live order status, rider location, and ETA via SSE',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request: FastifyRequest, reply) => {
      const { id } = orderIdParamsSchema.parse(request.params);
      const query = trackQuerySchema.parse(request.query);

      // Authorize via Authorization Bearer header OR short-lived query token
      let user: AuthTokenPayload;
      if (request.headers.authorization) {
        await authenticate(request, reply);
        user = request.user;
      } else if (query.token) {
        try {
          user = app.jwt.verify<AuthTokenPayload>(query.token);
        } catch {
          throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired tracking token');
        }
      } else {
        throw new AppError(401, 'UNAUTHORIZED', 'Missing Bearer token or tracking token');
      }

      const orderRes = await app.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
      if (!orderRes.rowCount || orderRes.rowCount === 0) {
        throw new AppError(404, 'NOT_FOUND', `Order ${id} not found`);
      }
      const order = orderRes.rows[0];

      if (!isAuthorizedForOrder(user, order)) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to track this order');
      }

      // Read current rider position & ETA for the initial snapshot
      let riderPos: { lat: number; lng: number } | null = null;
      let speedMps: number | null = null;
      let riderOnline = false;

      if (order.rider_id) {
        const meta = await app.redis.command.hgetall(REDIS_KEYS.riderMeta(order.rider_id));
        const alive = await app.redis.command.exists(REDIS_KEYS.riderOnline(order.rider_id));
        riderOnline = alive > 0;

        if (meta.lat && meta.lng) {
          riderPos = { lat: Number(meta.lat), lng: Number(meta.lng) };
          speedMps = meta.speed_mps ? Number(meta.speed_mps) : null;
        } else {
          const riderRes = await app.db.query<{
            last_lat: number | null;
            last_lng: number | null;
            is_online: boolean;
          }>('SELECT last_lat, last_lng, is_online FROM riders WHERE id = $1', [order.rider_id]);
          if (riderRes.rowCount && riderRes.rows[0].last_lat !== null && riderRes.rows[0].last_lng !== null) {
            riderPos = {
              lat: riderRes.rows[0].last_lat,
              lng: riderRes.rows[0].last_lng,
            };
            riderOnline = riderOnline || riderRes.rows[0].is_online;
          }
        }
      }

      const { eta_seconds, distance_remaining_km } = estimateEtaSeconds(
        order.status,
        riderPos,
        { lat: order.pickup_lat, lng: order.pickup_lng },
        { lat: order.dropoff_lat, lng: order.dropoff_lng },
        speedMps,
      );

      // Hijack Fastify response to stream SSE frames directly
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      // Always send fresh snapshot first so reconnects recover any missed Pub/Sub events
      writeSseEvent(raw, 'snapshot', {
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        rider_id: order.rider_id,
        rider_online: riderOnline,
        lat: riderPos?.lat ?? null,
        lng: riderPos?.lng ?? null,
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        eta_seconds,
        distance_remaining_km,
        ts: new Date().toISOString(),
      });

      const channel = orderEventsChannel(id);
      const sub = app.redis.subscriber.duplicate();

      const onMessage = (msgChannel: string, message: string) => {
        if (msgChannel !== channel || raw.writableEnded) return;
        try {
          const parsed = JSON.parse(message) as Record<string, unknown>;
          const eventName = typeof parsed.type === 'string' ? parsed.type : 'message';
          writeSseEvent(raw, eventName, parsed);
        } catch {
          raw.write(`data: ${message}\n\n`);
        }
      };

      sub.on('message', onMessage);
      await sub.subscribe(channel);

      const keepAlive = setInterval(() => {
        if (!raw.writableEnded) {
          raw.write(': keep-alive\n\n');
        }
      }, 15_000);
      keepAlive.unref();

      const cleanup = () => {
        clearInterval(keepAlive);
        sub.off('message', onMessage);
        void sub
          .unsubscribe(channel)
          .catch(() => {})
          .finally(() => {
            void sub.quit().catch(() => {});
          });
      };

      request.raw.on('close', cleanup);
      request.raw.on('error', cleanup);
    },
  );
}
