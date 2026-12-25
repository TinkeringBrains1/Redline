import type { Redis } from 'ioredis';
import { haversineKm, REDIS_KEYS, type LatLng } from '../../common/geo.js';
import type { DbPool } from '../../db/pool.js';

export interface SurgeSnapshot {
  multiplier: number;
  demand: number;
  supply: number;
  ratio: number;
}

/**
 * Computes surge multiplier for a pickup coordinate using nearby READY unassigned orders
 * vs online riders with free capacity within 2 km.
 */
export async function computeSurgeMultiplier(
  db: DbPool,
  redis: Redis,
  pickup: LatLng,
  radiusKm = 2.0,
): Promise<SurgeSnapshot> {
  // Approximate bounding box for fast indexed query
  const latDelta = radiusKm / 111;
  const lngDelta = radiusKm / (111 * Math.max(0.2, Math.cos((pickup.lat * Math.PI) / 180)));

  const demandRes = await db.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM orders
     WHERE status = 'READY'
       AND rider_id IS NULL
       AND pickup_lat BETWEEN $1 AND $2
       AND pickup_lng BETWEEN $3 AND $4`,
    [
      pickup.lat - latDelta,
      pickup.lat + latDelta,
      pickup.lng - lngDelta,
      pickup.lng + lngDelta,
    ],
  );
  const demand = Number(demandRes.rows[0]?.cnt ?? 0);

  const nearby = (await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    'FROMLONLAT',
    pickup.lng,
    pickup.lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'COUNT',
    100,
  )) as string[];

  let supply = 0;
  if (nearby.length > 0) {
    const aliveIds: string[] = [];
    const pipeline = redis.pipeline();
    for (const id of nearby) {
      pipeline.exists(REDIS_KEYS.riderOnline(id));
    }
    const results = await pipeline.exec();
    for (let i = 0; i < nearby.length; i++) {
      if (results?.[i]?.[1] === 1) aliveIds.push(nearby[i]);
    }
    if (aliveIds.length > 0) {
      const supplyRes = await db.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM riders
         WHERE id = ANY($1::uuid[])
           AND is_online = TRUE
           AND active_order_count < capacity`,
        [aliveIds],
      );
      supply = Number(supplyRes.rows[0]?.cnt ?? 0);
    }
  }

  const ratio = demand / Math.max(supply, 1);
  let multiplier = 1.0;
  if (ratio > 4.0) multiplier = 2.0;
  else if (ratio > 2.5) multiplier = 1.5;
  else if (ratio > 1.5) multiplier = 1.25;

  return {
    multiplier,
    demand,
    supply,
    ratio: Math.round(ratio * 100) / 100,
  };
}

/**
 * Finds a compatible second READY unassigned order for 2-order batching.
 * Criteria:
 *  - Pickup within 1.0 km of primary order pickup
 *  - Drop-off detour <= 2.5 km compared to serving both individually
 */
export async function findBatchCompanion(
  db: DbPool,
  primary: {
    id: string;
    pickup_lat: number;
    pickup_lng: number;
    dropoff_lat: number;
    dropoff_lng: number;
  },
): Promise<{ companion_id: string; detour_km: number } | null> {
  const candidates = await db.query<{
    id: string;
    pickup_lat: number;
    pickup_lng: number;
    dropoff_lat: number;
    dropoff_lng: number;
  }>(
    `SELECT o.id, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng
     FROM orders o
     WHERE o.id <> $1
       AND o.status = 'READY'
       AND o.rider_id IS NULL
       AND o.batch_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers d
         WHERE d.order_id = o.id AND d.status = 'PENDING' AND d.expires_at > NOW()
       )
     ORDER BY o.ready_at ASC
     LIMIT 25`,
    [primary.id],
  );

  const pA: LatLng = { lat: primary.pickup_lat, lng: primary.pickup_lng };
  const dA: LatLng = { lat: primary.dropoff_lat, lng: primary.dropoff_lng };
  const soloA = haversineKm(pA, dA);

  let best: { companion_id: string; detour_km: number } | null = null;

  for (const row of candidates.rows) {
    const pB: LatLng = { lat: row.pickup_lat, lng: row.pickup_lng };
    const dB: LatLng = { lat: row.dropoff_lat, lng: row.dropoff_lng };

    const pickupGapKm = haversineKm(pA, pB);
    if (pickupGapKm > 1.0) continue;

    const soloB = haversineKm(pB, dB);
    const routeAB = pickupGapKm + haversineKm(pB, dA) + haversineKm(dA, dB);
    const routeBA = pickupGapKm + haversineKm(pB, dB) + haversineKm(dB, dA);
    const batchedDist = Math.min(routeAB, routeBA);
    const detourKm = Math.max(0, batchedDist - Math.max(soloA, soloB));

    if (detourKm <= 2.5 && (!best || detourKm < best.detour_km)) {
      best = {
        companion_id: row.id,
        detour_km: Math.round(detourKm * 1000) / 1000,
      };
    }
  }

  return best;
}

/**
 * Scores a rider candidate during surge-aware assignment: lower score is better.
 * Penalizes riders nearing capacity so free headroom is preserved in busy zones.
 */
export function scoreRiderForSurge(
  distanceKm: number,
  activeOrders: number,
  capacity: number,
  surgeMultiplier: number,
): number {
  const utilization = capacity > 0 ? activeOrders / capacity : 1;
  const utilizationPenaltyKm = utilization * (surgeMultiplier >= 1.5 ? 2.0 : 0.75);
  return distanceKm + utilizationPenaltyKm;
}
