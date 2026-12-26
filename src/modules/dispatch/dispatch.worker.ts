import { Worker, type Job, type Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { AppEnv } from '../../config/env.js';
import { withTransaction, type DbPool } from '../../db/pool.js';
import { REDIS_KEYS } from '../../common/geo.js';
import {
  computeSurgeMultiplier,
  findBatchCompanion,
  scoreRiderForSurge,
} from './bonus.js';
import {
  DISPATCH_QUEUE_NAME,
  toJobId,
  type DispatchOrderJobData,
  type OfferTimeoutJobData,
} from './queues.js';

export class DispatchWorker {
  private worker: Worker | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: DbPool,
    private readonly redis: Redis,
    private readonly queue: Queue,
    private readonly bullConnection: Redis,
    private readonly env: AppEnv,
  ) {}

  start(): void {
    this.worker = new Worker(
      DISPATCH_QUEUE_NAME,
      async (job: Job) => {
        if (job.name === 'dispatch-order') {
          await this.handleDispatchOrder(job.data as DispatchOrderJobData);
        } else if (job.name === 'offer-timeout') {
          await this.handleOfferTimeout(job.data as OfferTimeoutJobData);
        } else if (job.name === 'offline-sweep') {
          await this.handleOfflineSweep();
        }
      },
      {
        connection: this.bullConnection,
        concurrency: 10,
      },
    );

    this.worker.on('failed', (job, err) => {
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'Dispatch worker job failed',
          jobId: job?.id,
          jobName: job?.name,
          error: err.message,
        }),
      );
    });
    this.worker.on('error', (err) => {
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'Dispatch worker error',
          error: err.message,
        }),
      );
    });

    // Periodic offline sweep every 10 seconds (60s silence -> offline)
    this.sweepTimer = setInterval(() => {
      void this.handleOfflineSweep().catch((err) => {
        console.error(
          JSON.stringify({
            level: 'error',
            msg: 'Offline sweep failed',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      });
    }, 10_000);
    this.sweepTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
  }

  /**
   * Assigns an offer to the nearest online rider with free capacity.
   * Safe under parallel execution via DB row locking & partial unique index.
   */
  async handleDispatchOrder(data: DispatchOrderJobData): Promise<{ offered: boolean; rider_id?: string; offer_id?: string }> {
    const orderRes = await this.db.query<{
      id: string;
      status: string;
      rider_id: string | null;
      pickup_lat: number;
      pickup_lng: number;
      dropoff_lat: number;
      dropoff_lng: number;
    }>(
      `SELECT id, status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
       FROM orders WHERE id = $1`,
      [data.order_id],
    );

    if (!orderRes.rowCount || orderRes.rowCount === 0) {
      return { offered: false };
    }
    const order = orderRes.rows[0];
    if (order.status !== 'READY' || order.rider_id !== null) {
      return { offered: false };
    }

    // Bonus (feature-gated): surge-aware multiplier
    let surgeMultiplier = 1.0;
    if (this.env.ENABLE_SURGE) {
      const surge = await computeSurgeMultiplier(this.db, this.redis, {
        lat: order.pickup_lat,
        lng: order.pickup_lng,
      });
      surgeMultiplier = surge.multiplier;
      await this.db.query(
        'UPDATE orders SET surge_multiplier = $2 WHERE id = $1',
        [order.id, surgeMultiplier],
      );
    }

    // Bonus (feature-gated): optional 2-order batching
    let batchOrderIds: string[] = [order.id];
    if (this.env.ENABLE_BATCHING) {
      const companion = await findBatchCompanion(this.db, order);
      if (companion) {
        batchOrderIds = [order.id, companion.companion_id];
      }
    }
    const neededCapacity = batchOrderIds.length;

    const excludedSet = new Set(data.excluded_rider_ids ?? []);
    const radiusSteps = Array.from(
      new Set([
        data.radius_km || this.env.DISPATCH_INITIAL_RADIUS_KM,
        this.env.DISPATCH_INITIAL_RADIUS_KM,
        Math.min(this.env.DISPATCH_MAX_RADIUS_KM, 10),
        this.env.DISPATCH_MAX_RADIUS_KM,
      ]),
    ).sort((a, b) => a - b);

    let selected: { rider_id: string; distance_km: number; score: number } | null = null;

    // Over-fetch & expand radius so stale GEO members never block discovery of a valid rider
    for (const radiusKm of radiusSteps) {
      const candidates = (await this.redis.geosearch(
        REDIS_KEYS.ridersGeo,
        'FROMLONLAT',
        order.pickup_lng,
        order.pickup_lat,
        'BYRADIUS',
        radiusKm,
        'km',
        'ASC',
        'COUNT',
        50,
        'WITHDIST',
      )) as Array<[string, string]>;

      const validCandidates: Array<{ rider_id: string; distance_km: number; score: number }> = [];

      for (const [riderId, distStr] of candidates) {
        if (excludedSet.has(riderId)) continue;

        // Heartbeat key defines live online status; GEO alone is never authoritative
        const alive = await this.redis.exists(REDIS_KEYS.riderOnline(riderId));
        if (alive === 0) {
          // Opportunistically prune stale member
          await this.redis.zrem(REDIS_KEYS.ridersGeo, riderId).catch(() => {});
          continue;
        }

        // Verify DB online state & available capacity
        const riderCheck = await this.db.query<{
          id: string;
          capacity: number;
          active_order_count: number;
          is_online: boolean;
        }>(
          `SELECT id, capacity, active_order_count, is_online
           FROM riders WHERE id = $1`,
          [riderId],
        );
        if (!riderCheck.rowCount || riderCheck.rowCount === 0) continue;
        const rider = riderCheck.rows[0];
        if (!rider.is_online || rider.active_order_count + neededCapacity > rider.capacity) continue;

        const distanceKm = Number.parseFloat(distStr);
        const score = this.env.ENABLE_SURGE
          ? scoreRiderForSurge(distanceKm, rider.active_order_count, rider.capacity, surgeMultiplier)
          : distanceKm;

        validCandidates.push({ rider_id: riderId, distance_km: distanceKm, score });

        // Fast path when surge scoring is off: nearest valid candidate wins immediately
        if (!this.env.ENABLE_SURGE) break;
      }

      if (validCandidates.length > 0) {
        validCandidates.sort((a, b) => a.score - b.score);
        selected = validCandidates[0];
        break;
      }
    }

    if (!selected) {
      // A READY order must not be stranded merely because no rider is online at
      // this moment. Keep a durable delayed retry in BullMQ; the order/status
      // checks at the start of this handler make stale retries harmless.
      const retryKey = `dispatch:${data.order_id}:retry:${data.attempt + 1}`;
      await this.queue.add(
        'dispatch-order',
        {
          order_id: data.order_id,
          attempt: data.attempt + 1,
          excluded_rider_ids: [],
          radius_km: this.env.DISPATCH_MAX_RADIUS_KM,
        },
        {
          jobId: toJobId(retryKey),
          delay: 3000,
        },
      );
      return { offered: false };
    }

    // Create exactly one PENDING offer inside a transaction
    const createdOffer = await withTransaction(this.db, async (client) => {
      const lockedOrder = await client.query<{ status: string; rider_id: string | null }>(
        'SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE',
        [data.order_id],
      );
      if (
        !lockedOrder.rowCount ||
        lockedOrder.rows[0].status !== 'READY' ||
        lockedOrder.rows[0].rider_id !== null
      ) {
        return null;
      }

      // Expire any stale pending offer for this order before inserting
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= NOW()`,
        [data.order_id],
      );

      // Check if an active unexpired PENDING offer already exists
      const existingPending = await client.query<{ id: string }>(
        `SELECT id FROM dispatch_offers
         WHERE order_id = $1 AND status = 'PENDING'`,
        [data.order_id],
      );
      if (existingPending.rowCount && existingPending.rowCount > 0) {
        return null;
      }

      const insertRes = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO dispatch_offers (
           order_id, rider_id, status, attempt_number, distance_km, batch_order_ids, expires_at
         )
         VALUES ($1, $2, 'PENDING', $3, $4, $6::uuid[], NOW() + make_interval(secs => $5))
          RETURNING id, expires_at`,
        [
          data.order_id,
          selected.rider_id,
          data.attempt,
          selected.distance_km,
          this.env.OFFER_TIMEOUT_MS / 1000,
          batchOrderIds.length > 1 ? batchOrderIds : null,
        ],
      );
      const offer = insertRes.rows[0];
      const offerId = offer.id;

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
         VALUES ($1, 'READY', 'READY', 'dispatch_worker', 'admin', 'OFFER_CREATED', $2::jsonb)`,
        [
          data.order_id,
          JSON.stringify({
            offer_id: offerId,
            rider_id: selected.rider_id,
            attempt: data.attempt,
            distance_km: selected.distance_km,
          }),
        ],
      );

      // Schedule durable timeout via outbox
      const timeoutDedupeKey = `offer-timeout:${offerId}`;
      await client.query(
        `INSERT INTO outbox_events (event_type, aggregate_id, payload, dedupe_key)
         VALUES ('OFFER_TIMEOUT', $1, $2::jsonb, $3)
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [
          data.order_id,
          JSON.stringify({
            offer_id: offerId,
            order_id: data.order_id,
            attempt: data.attempt,
            excluded_rider_ids: [...excludedSet, selected.rider_id],
            radius_km: data.radius_km,
            // The relay may be delayed. Passing the persisted deadline, rather
            // than another relative 30-second delay, preserves the offer SLA.
            expires_at: offer.expires_at.toISOString(),
          }),
          timeoutDedupeKey,
        ],
      );

      return offerId;
    });

    if (!createdOffer) {
      return { offered: false };
    }

    return {
      offered: true,
      rider_id: selected.rider_id,
      offer_id: createdOffer,
    };
  }

  /**
   * Conditionally expires a PENDING offer and emits the next dispatch attempt via outbox.
   * Safe when racing against rider acceptance.
   */
  async handleOfferTimeout(data: OfferTimeoutJobData): Promise<{ expired: boolean }> {
    const expired = await withTransaction(this.db, async (client) => {
      const updateRes = await client.query<{ rider_id: string; attempt_number: number }>(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
       WHERE id = $1
         AND status = 'PENDING'
         AND expires_at <= NOW()
         RETURNING rider_id, attempt_number`,
        [data.offer_id],
      );

      if (!updateRes.rowCount || updateRes.rowCount === 0) {
        return false;
      }

      const { rider_id, attempt_number } = updateRes.rows[0];

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
         VALUES ($1, 'READY', 'READY', 'dispatch_worker', 'admin', 'OFFER_EXPIRED', $2::jsonb)`,
        [
          data.order_id,
          JSON.stringify({ offer_id: data.offer_id, rider_id, attempt: attempt_number }),
        ],
      );

      // Only retry if order is still READY and unassigned
      const orderRes = await client.query<{ status: string; rider_id: string | null }>(
        'SELECT status, rider_id FROM orders WHERE id = $1',
        [data.order_id],
      );
      if (
        orderRes.rowCount &&
        orderRes.rows[0].status === 'READY' &&
        orderRes.rows[0].rider_id === null
      ) {
        const nextAttempt = attempt_number + 1;
        const excluded = Array.from(new Set([...(data.excluded_rider_ids ?? []), rider_id]));
        const dedupeKey = `dispatch:${data.order_id}:${nextAttempt}`;
        await client.query(
          `INSERT INTO outbox_events (event_type, aggregate_id, payload, dedupe_key)
           VALUES ('DISPATCH_ORDER', $1, $2::jsonb, $3)
           ON CONFLICT (dedupe_key) DO NOTHING`,
          [
            data.order_id,
            JSON.stringify({
              order_id: data.order_id,
              attempt: nextAttempt,
              excluded_rider_ids: excluded,
              radius_km: data.radius_km || this.env.DISPATCH_MAX_RADIUS_KM,
            }),
            dedupeKey,
          ],
        );
      }

      return true;
    });

    return { expired };
  }

  /**
   * Marks riders offline after 60s of silence and removes them from Redis GEO.
   */
  async handleOfflineSweep(): Promise<number> {
    const ttlSeconds = this.env.RIDER_HEARTBEAT_TTL_SECONDS;
    const res = await this.db.query<{ id: string }>(
      `UPDATE riders
       SET is_online = FALSE
       WHERE is_online = TRUE
         AND (last_ping_at IS NULL OR last_ping_at < NOW() - make_interval(secs => $1))
       RETURNING id`,
      [ttlSeconds],
    );

    if (res.rows.length > 0) {
      const ids = res.rows.map((r) => r.id);
      await this.redis.zrem(REDIS_KEYS.ridersGeo, ...ids).catch(() => {});
    }

    return res.rows.length;
  }
}
