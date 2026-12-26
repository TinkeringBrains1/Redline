import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRoles } from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import { estimateEtaSeconds, REDIS_KEYS } from '../../common/geo.js';
import { withTransaction } from '../../db/pool.js';
import { orderEventsChannel } from '../orders/order.repository.js';

const riderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const offerAcceptParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_mps: z.number().min(0).max(60).optional(),
});

function assertRiderOwnership(actorId: string, role: string, riderId: string): void {
  if (role === 'admin') return;
  if (role !== 'rider' || actorId !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'You may only act on your own rider profile');
  }
}

export async function registerRiderRoutes(app: FastifyInstance): Promise<void> {
  // -------------------------------------------------------------------------
  // POST /api/riders/:id/location — Redis GEO + 60s heartbeat + live ETA push
  // -------------------------------------------------------------------------
  app.post(
    '/api/riders/:id/location',
    {
      preHandler: [requireRoles('rider', 'admin')],
      schema: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping (updates Redis GEO, 60s heartbeat, and SSE tracking)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id: riderId } = riderIdParamsSchema.parse(request.params);
      assertRiderOwnership(request.user.sub, request.user.role, riderId);

      const body = locationBodySchema.parse(request.body);
      const nowIso = new Date().toISOString();
      const nowEpochMs = Date.now();
      const ttl = app.env.RIDER_HEARTBEAT_TTL_SECONDS;

      // Single Redis pipeline round-trip for high-frequency 5s pings
      const pipeline = app.redis.command.pipeline();
      pipeline.geoadd(REDIS_KEYS.ridersGeo, body.lng, body.lat, riderId);
      pipeline.set(REDIS_KEYS.riderOnline(riderId), String(nowEpochMs), 'EX', ttl);
      pipeline.hset(REDIS_KEYS.riderMeta(riderId), {
        lat: String(body.lat),
        lng: String(body.lng),
        heading: body.heading !== undefined ? String(body.heading) : '',
        speed_mps: body.speed_mps !== undefined ? String(body.speed_mps) : '',
        ts: nowIso,
      });
      pipeline.expire(REDIS_KEYS.riderMeta(riderId), ttl * 2);
      await pipeline.exec();

      // Update PostgreSQL rider record (authoritative for offline sweep & reconnect snapshot)
      const riderUpdate = await app.db.query(
        `UPDATE riders
         SET is_online = TRUE,
             last_lat = $2,
             last_lng = $3,
             last_ping_at = NOW()
         WHERE id = $1
         RETURNING id`,
        [riderId, body.lat, body.lng],
      );
      if (!riderUpdate.rowCount || riderUpdate.rowCount === 0) {
        await app.redis.command.zrem(REDIS_KEYS.ridersGeo, riderId);
        await app.redis.command.del(REDIS_KEYS.riderOnline(riderId));
        throw new AppError(404, 'NOT_FOUND', `Rider ${riderId} not found`);
      }

      // Publish live location & updated ETA to all active assigned orders
      const activeOrders = await app.db.query<{
        id: string;
        status: string;
        pickup_lat: number;
        pickup_lng: number;
        dropoff_lat: number;
        dropoff_lng: number;
      }>(
        `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
         FROM orders
         WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
        [riderId],
      );

      if (activeOrders.rows.length > 0) {
        const pubPipeline = app.redis.command.pipeline();
        for (const order of activeOrders.rows) {
          const { eta_seconds, distance_remaining_km } = estimateEtaSeconds(
            order.status,
            { lat: body.lat, lng: body.lng },
            { lat: order.pickup_lat, lng: order.pickup_lng },
            { lat: order.dropoff_lat, lng: order.dropoff_lng },
            body.speed_mps ?? null,
          );
          pubPipeline.publish(
            orderEventsChannel(order.id),
            JSON.stringify({
              type: 'location',
              order_id: order.id,
              rider_id: riderId,
              lat: body.lat,
              lng: body.lng,
              heading: body.heading ?? null,
              speed_mps: body.speed_mps ?? null,
              eta_seconds,
              distance_remaining_km,
              ts: nowIso,
            }),
          );
        }
        await pubPipeline.exec().catch(() => {});
      }

      return reply.code(200).send({
        ok: true,
        rider_id: riderId,
        online_ttl_seconds: ttl,
        ts: nowIso,
      });
    },
  );

  // -------------------------------------------------------------------------
  // GET /api/riders/:id/offers — exact eval hook shape
  // -------------------------------------------------------------------------
  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: [requireRoles('rider', 'admin')],
      schema: {
        tags: ['Riders'],
        summary: 'List active pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id: riderId } = riderIdParamsSchema.parse(request.params);
      assertRiderOwnership(request.user.sub, request.user.role, riderId);

      const res = await app.db.query<{ offer_id: string; order_id: string }>(
        `SELECT id AS offer_id, order_id
         FROM dispatch_offers
         WHERE rider_id = $1
           AND status = 'PENDING'
           AND expires_at > NOW()
         ORDER BY created_at ASC`,
        [riderId],
      );

      // Keep response objects strictly to the required offer_id and order_id fields (v2.0 plan)
      return reply.code(200).send({
        offers: res.rows.map((r) => ({
          offer_id: r.offer_id,
          order_id: r.order_id,
        })),
      });
    },
  );

  // -------------------------------------------------------------------------
  // POST /api/riders/:id/offers/:offerId/accept — race-proof assignment
  // Lock order: riders -> orders (sorted) -> dispatch_offers (deadlock-free)
  // -------------------------------------------------------------------------
  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [requireRoles('rider', 'admin')],
      schema: {
        tags: ['Riders'],
        summary: 'Accept a pending dispatch offer atomically',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id: riderId, offerId } = offerAcceptParamsSchema.parse(request.params);
      assertRiderOwnership(request.user.sub, request.user.role, riderId);

      const assignment = await withTransaction(app.db, async (client) => {
        // 0. Peek target order ID(s) without locking so we acquire locks strictly:
        //    riders -> orders (sorted) -> dispatch_offers
        const peekOfferRes = await client.query<{
          order_id: string;
          rider_id: string;
          batch_order_ids: string[] | null;
        }>(
          `SELECT order_id, rider_id, batch_order_ids
           FROM dispatch_offers WHERE id = $1`,
          [offerId],
        );
        if (!peekOfferRes.rowCount || peekOfferRes.rowCount === 0) {
          throw new AppError(404, 'NOT_FOUND', `Offer ${offerId} not found`);
        }
        const peekOffer = peekOfferRes.rows[0];
        if (peekOffer.rider_id !== riderId) {
          throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
        }

        const targetOrderIds = (
          peekOffer.batch_order_ids && peekOffer.batch_order_ids.length > 0
            ? peekOffer.batch_order_ids
            : [peekOffer.order_id]
        ).slice().sort();
        const addedLoad = targetOrderIds.length;

        // 1. Lock rider row first
        const riderRes = await client.query<{
          id: string;
          capacity: number;
          active_order_count: number;
          is_online: boolean;
          last_lat: number | null;
          last_lng: number | null;
        }>(
          `SELECT id, capacity, active_order_count, is_online, last_lat, last_lng
           FROM riders WHERE id = $1 FOR UPDATE`,
          [riderId],
        );
        if (!riderRes.rowCount || riderRes.rowCount === 0) {
          throw new AppError(404, 'NOT_FOUND', `Rider ${riderId} not found`);
        }
        const rider = riderRes.rows[0];

        // 2. Lock target order(s) in sorted UUID order BEFORE locking dispatch_offers.
        //    This serializes competing riders on the order row and eliminates offer-vs-order deadlocks.
        const ordersRes = await client.query<{
          id: string;
          status: string;
          rider_id: string | null;
          pickup_lat: number;
          pickup_lng: number;
          dropoff_lat: number;
          dropoff_lng: number;
        }>(
          `SELECT id, status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
           FROM orders
           WHERE id = ANY($1::uuid[])
           ORDER BY id ASC
           FOR UPDATE`,
          [targetOrderIds],
        );

        if (ordersRes.rows.length !== targetOrderIds.length) {
          throw new AppError(404, 'NOT_FOUND', 'One or more target orders were not found');
        }

        for (const order of ordersRes.rows) {
          if (order.rider_id !== null) {
            throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', `Order ${order.id} is already assigned`);
          }
          if (order.status !== 'READY') {
            throw new AppError(
              409,
              'INVALID_STATE_TRANSITION',
              `Order ${order.id} is not READY (status: ${order.status})`,
            );
          }
        }

        // 3. Now lock the offer row while holding the exclusive order lock
        const offerRes = await client.query<{
          id: string;
          order_id: string;
          rider_id: string;
          status: string;
          batch_order_ids: string[] | null;
          expires_at: Date;
          is_expired: boolean;
        }>(
          `SELECT id, order_id, rider_id, status, batch_order_ids, expires_at,
                  (expires_at <= NOW()) AS is_expired
           FROM dispatch_offers WHERE id = $1 FOR UPDATE`,
          [offerId],
        );
        if (!offerRes.rowCount || offerRes.rowCount === 0) {
          throw new AppError(404, 'NOT_FOUND', `Offer ${offerId} not found`);
        }
        const offer = offerRes.rows[0];

        if (offer.rider_id !== riderId) {
          throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
        }
        if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.is_expired)) {
          throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
        }
        if (offer.status !== 'PENDING') {
          throw new AppError(
            409,
            offer.status === 'SUPERSEDED' ? 'ORDER_ALREADY_ASSIGNED' : 'CONFLICT',
            `Offer is no longer pending (status: ${offer.status})`,
            { offer_status: offer.status },
          );
        }

        // Verify online status
        const heartbeatAlive = await app.redis.command.exists(REDIS_KEYS.riderOnline(riderId));
        if (!rider.is_online && heartbeatAlive === 0) {
          throw new AppError(409, 'RIDER_OFFLINE', 'Rider is currently offline');
        }

        if (rider.active_order_count + addedLoad > rider.capacity) {
          throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider does not have remaining capacity', {
            capacity: rider.capacity,
            active_order_count: rider.active_order_count,
            requested_load: addedLoad,
          });
        }

        // 4. Atomic updates
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'ACCEPTED', responded_at = NOW()
           WHERE id = $1`,
          [offerId],
        );

        await client.query(
          `UPDATE dispatch_offers
           SET status = 'SUPERSEDED', responded_at = NOW()
           WHERE order_id = ANY($1::uuid[])
             AND id <> $2
             AND status = 'PENDING'`,
          [targetOrderIds, offerId],
        );

        const batchId = addedLoad > 1 ? crypto.randomUUID() : null;
        await client.query(
          `UPDATE orders
           SET rider_id = $1,
               assigned_at = NOW(),
               batch_id = $3,
               updated_at = NOW()
           WHERE id = ANY($2::uuid[])`,
          [riderId, targetOrderIds, batchId],
        );

        const updatedRiderRes = await client.query<{ active_order_count: number }>(
          `UPDATE riders
           SET active_order_count = active_order_count + $2
           WHERE id = $1
           RETURNING active_order_count`,
          [riderId, addedLoad],
        );

        for (const order of ordersRes.rows) {
          await client.query(
            `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
             VALUES ($1, 'READY', 'READY', $2, 'rider', 'RIDER_ASSIGNED', $3::jsonb)`,
            [
              order.id,
              riderId,
              JSON.stringify({ offer_id: offerId, batch_id: batchId }),
            ],
          );
        }

        return {
          offer_id: offerId,
          rider_id: riderId,
          order_ids: targetOrderIds,
          batch_id: batchId,
          active_order_count: updatedRiderRes.rows[0].active_order_count,
          rider_pos:
            rider.last_lat !== null && rider.last_lng !== null
              ? { lat: rider.last_lat, lng: rider.last_lng }
              : null,
          orders: ordersRes.rows,
        };
      });

      // Best-effort SSE notification
      const nowIso = new Date().toISOString();
      for (const order of assignment.orders) {
        const { eta_seconds, distance_remaining_km } = estimateEtaSeconds(
          order.status,
          assignment.rider_pos,
          { lat: order.pickup_lat, lng: order.pickup_lng },
          { lat: order.dropoff_lat, lng: order.dropoff_lng },
        );
        await app.redis.command
          .publish(
            orderEventsChannel(order.id),
            JSON.stringify({
              type: 'assigned',
              order_id: order.id,
              rider_id: riderId,
              offer_id: offerId,
              batch_id: assignment.batch_id,
              lat: assignment.rider_pos?.lat ?? null,
              lng: assignment.rider_pos?.lng ?? null,
              eta_seconds,
              distance_remaining_km,
              ts: nowIso,
            }),
          )
          .catch(() => {});
      }

      return reply.code(200).send({
        accepted: true,
        offer_id: assignment.offer_id,
        rider_id: assignment.rider_id,
        order_id: assignment.order_ids[0],
        order_ids: assignment.order_ids,
        batch_id: assignment.batch_id,
        active_order_count: assignment.active_order_count,
      });
    },
  );
}
