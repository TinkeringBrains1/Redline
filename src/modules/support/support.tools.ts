import type { Redis } from 'ioredis';
import { estimateEtaSeconds, REDIS_KEYS } from '../../common/geo.js';
import { centsToMajorNumber } from '../../common/money.js';
import type { DbPool } from '../../db/pool.js';
import type { OrderEventRow, OrderRow } from '../orders/order.repository.js';

export type DelayReasonCode =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDER_TIMEOUT'
  | 'TRAFFIC_OR_SLOW_TRANSIT'
  | 'BATCH_DETOUR';

export interface DelayClassification {
  reason_code: DelayReasonCode;
  confidence: number;
  explanation: string;
  evidence: Record<string, unknown>;
}

export interface ToolCallTrace {
  tool: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

export class SupportTools {
  constructor(
    private readonly db: DbPool,
    private readonly redis: Redis,
  ) {}

  async getOrderStatus(orderId: string): Promise<Record<string, unknown>> {
    const res = await this.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
    if (!res.rowCount || res.rowCount === 0) {
      return { found: false, order_id: orderId };
    }
    const o = res.rows[0];
    return {
      found: true,
      order_id: o.id,
      status: o.status,
      payment_status: o.payment_status,
      total: centsToMajorNumber(o.total_cents),
      total_cents: Number(o.total_cents),
      rider_id: o.rider_id,
      batch_id: o.batch_id,
      placed_at: o.placed_at instanceof Date ? o.placed_at.toISOString() : o.placed_at,
      accepted_at: o.accepted_at instanceof Date ? o.accepted_at.toISOString() : o.accepted_at,
      ready_at: o.ready_at instanceof Date ? o.ready_at.toISOString() : o.ready_at,
      assigned_at: o.assigned_at instanceof Date ? o.assigned_at.toISOString() : o.assigned_at,
      picked_up_at: o.picked_up_at instanceof Date ? o.picked_up_at.toISOString() : o.picked_up_at,
      delivered_at: o.delivered_at instanceof Date ? o.delivered_at.toISOString() : o.delivered_at,
      cancelled_at: o.cancelled_at instanceof Date ? o.cancelled_at.toISOString() : o.cancelled_at,
    };
  }

  async getDispatchHistory(orderId: string): Promise<Record<string, unknown>> {
    const offersRes = await this.db.query<{
      id: string;
      rider_id: string;
      status: string;
      attempt_number: number;
      distance_km: number | null;
      expires_at: Date;
      created_at: Date;
    }>(
      `SELECT id, rider_id, status, attempt_number, distance_km, expires_at, created_at
       FROM dispatch_offers
       WHERE order_id = $1
       ORDER BY attempt_number ASC, created_at ASC`,
      [orderId],
    );

    const eventsRes = await this.db.query<OrderEventRow>(
      `SELECT id, from_status, to_status, event_type, actor_role, metadata, created_at
       FROM order_events
       WHERE order_id = $1
       ORDER BY created_at ASC, id ASC`,
      [orderId],
    );

    const expiredOffers = offersRes.rows.filter((o) => o.status === 'EXPIRED').length;
    const pendingOffers = offersRes.rows.filter((o) => o.status === 'PENDING').length;

    return {
      order_id: orderId,
      offer_count: offersRes.rows.length,
      expired_offer_count: expiredOffers,
      pending_offer_count: pendingOffers,
      offers: offersRes.rows.map((o) => ({
        offer_id: o.id,
        rider_id: o.rider_id,
        status: o.status,
        attempt_number: o.attempt_number,
        distance_km: o.distance_km,
        created_at: o.created_at.toISOString(),
        expires_at: o.expires_at.toISOString(),
      })),
      events: eventsRes.rows.map((e) => ({
        event_type: e.event_type,
        from_status: e.from_status,
        to_status: e.to_status,
        created_at: e.created_at instanceof Date ? e.created_at.toISOString() : e.created_at,
      })),
    };
  }

  async getRiderEta(orderId: string): Promise<Record<string, unknown>> {
    const orderRes = await this.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
    if (!orderRes.rowCount || orderRes.rowCount === 0) {
      return { found: false, eta_seconds: null };
    }
    const order = orderRes.rows[0];
    if (!order.rider_id) {
      return {
        found: true,
        rider_assigned: false,
        rider_online: false,
        eta_seconds: null,
        distance_remaining_km: null,
      };
    }

    const alive = await this.redis.exists(REDIS_KEYS.riderOnline(order.rider_id));
    const meta = await this.redis.hgetall(REDIS_KEYS.riderMeta(order.rider_id));

    let riderPos: { lat: number; lng: number } | null = null;
    let speedMps: number | null = null;
    if (meta.lat && meta.lng) {
      riderPos = { lat: Number(meta.lat), lng: Number(meta.lng) };
      speedMps = meta.speed_mps ? Number(meta.speed_mps) : null;
    } else {
      const rRes = await this.db.query<{ last_lat: number | null; last_lng: number | null }>(
        'SELECT last_lat, last_lng FROM riders WHERE id = $1',
        [order.rider_id],
      );
      if (rRes.rowCount && rRes.rows[0].last_lat !== null && rRes.rows[0].last_lng !== null) {
        riderPos = { lat: rRes.rows[0].last_lat, lng: rRes.rows[0].last_lng };
      }
    }

    const eta = estimateEtaSeconds(
      order.status,
      riderPos,
      { lat: order.pickup_lat, lng: order.pickup_lng },
      { lat: order.dropoff_lat, lng: order.dropoff_lng },
      speedMps,
    );

    return {
      found: true,
      rider_assigned: true,
      rider_id: order.rider_id,
      rider_online: alive > 0,
      rider_location: riderPos,
      eta_seconds: eta.eta_seconds,
      distance_remaining_km: eta.distance_remaining_km,
      last_ping_ts: meta.ts || null,
    };
  }

  /**
   * Rule-based delay classifier grounded strictly in database timestamps and dispatch offers.
   * Persists every classification into delay_classifications for ops visibility.
   */
  async classifyDelayReason(orderId: string): Promise<DelayClassification> {
    const orderRes = await this.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
    if (!orderRes.rowCount || orderRes.rowCount === 0) {
      return {
        reason_code: 'ON_TIME',
        confidence: 0,
        explanation: 'Order not found.',
        evidence: {},
      };
    }

    const o = orderRes.rows[0];
    const offersRes = await this.db.query<{ status: string }>(
      'SELECT status FROM dispatch_offers WHERE order_id = $1',
      [orderId],
    );

    const nowMs = Date.now();
    const msSince = (d: Date | string | null | undefined) =>
      d ? nowMs - new Date(d).getTime() : 0;
    const msBetween = (a: Date | string | null, b: Date | string | null) =>
      a && b ? new Date(b).getTime() - new Date(a).getTime() : 0;

    const expiredOfferCount = offersRes.rows.filter((r) => r.status === 'EXPIRED').length;
    const totalOffers = offersRes.rows.length;

    let result: DelayClassification;

    if (o.status === 'PLACED' && o.payment_status !== 'SUCCEEDED' && msSince(o.placed_at) > 120_000) {
      result = {
        reason_code: 'PAYMENT_PENDING',
        confidence: 0.96,
        explanation: 'The order is waiting for payment confirmation before the restaurant can accept it.',
        evidence: { status: o.status, payment_status: o.payment_status, age_seconds: Math.round(msSince(o.placed_at) / 1000) },
      };
    } else if (
      (o.status === 'ACCEPTED' && msSince(o.accepted_at) > 15 * 60_000) ||
      (o.accepted_at && o.ready_at && msBetween(o.accepted_at, o.ready_at) > 15 * 60_000)
    ) {
      const prepSeconds = Math.round(
        (o.ready_at ? msBetween(o.accepted_at, o.ready_at) : msSince(o.accepted_at)) / 1000,
      );
      result = {
        reason_code: 'RESTAURANT_PREP_DELAY',
        confidence: 0.92,
        explanation: `Restaurant preparation took ${Math.round(prepSeconds / 60)} minutes, exceeding the 15-minute target.`,
        evidence: { prep_seconds: prepSeconds, status: o.status },
      };
    } else if (o.status === 'READY' && !o.rider_id && expiredOfferCount > 0) {
      result = {
        reason_code: 'RIDER_TIMEOUT',
        confidence: 0.91,
        explanation: `${expiredOfferCount} dispatch offer(s) expired before a rider accepted; the system is offering to the next rider.`,
        evidence: { expired_offer_count: expiredOfferCount, total_offers: totalOffers },
      };
    } else if (o.status === 'READY' && !o.rider_id && (totalOffers === 0 || msSince(o.ready_at) > 120_000)) {
      result = {
        reason_code: 'NO_RIDER_AVAILABLE',
        confidence: 0.89,
        explanation: 'The order is ready for pickup, but no nearby online rider with free capacity has been assigned yet.',
        evidence: { ready_age_seconds: Math.round(msSince(o.ready_at) / 1000), total_offers: totalOffers },
      };
    } else if (o.batch_id && (o.status === 'READY' || o.status === 'PICKED_UP') && msSince(o.assigned_at) > 20 * 60_000) {
      result = {
        reason_code: 'BATCH_DETOUR',
        confidence: 0.78,
        explanation: 'This order is grouped in a multi-order batch route, adding transit time.',
        evidence: { batch_id: o.batch_id },
      };
    } else if (o.status === 'PICKED_UP' && msSince(o.picked_up_at) > 25 * 60_000) {
      result = {
        reason_code: 'TRAFFIC_OR_SLOW_TRANSIT',
        confidence: 0.84,
        explanation: `The order has been in transit for ${Math.round(msSince(o.picked_up_at) / 60_000)} minutes after pickup.`,
        evidence: { transit_seconds: Math.round(msSince(o.picked_up_at) / 1000) },
      };
    } else if (expiredOfferCount > 0) {
      result = {
        reason_code: 'RIDER_TIMEOUT',
        confidence: 0.76,
        explanation: `Earlier dispatch experienced ${expiredOfferCount} rider offer timeout(s) before assignment.`,
        evidence: { expired_offer_count: expiredOfferCount, status: o.status },
      };
    } else {
      result = {
        reason_code: 'ON_TIME',
        confidence: 0.88,
        explanation: `Order is currently ${o.status} and progressing within normal delivery targets.`,
        evidence: { status: o.status, total_offers: totalOffers },
      };
    }

    // Persist classification for ops dashboard
    await this.db.query(
      `INSERT INTO delay_classifications (order_id, reason_code, confidence, explanation, evidence)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        orderId,
        result.reason_code,
        result.confidence,
        result.explanation,
        JSON.stringify(result.evidence),
      ],
    );

    return result;
  }
}
