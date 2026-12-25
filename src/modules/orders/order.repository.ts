import { centsToMajorNumber } from '../../common/money.js';
import type { OrderStatus, PaymentStatus } from './order.state.js';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total_cents: string | bigint;
  currency: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  items: unknown;
  batch_id: string | null;
  surge_multiplier: string | number;
  cancel_reason: string | null;
  placed_at: Date | string;
  accepted_at: Date | string | null;
  ready_at: Date | string | null;
  assigned_at: Date | string | null;
  picked_up_at: Date | string | null;
  delivered_at: Date | string | null;
  cancelled_at: Date | string | null;
  updated_at: Date | string;
}

export interface OrderEventRow {
  id: string | number;
  order_id: string;
  from_status: string | null;
  to_status: string;
  actor_id: string | null;
  actor_role: string | null;
  event_type: string;
  metadata: Record<string, unknown>;
  created_at: Date | string;
}

export function serializeOrder(row: OrderRow, events?: OrderEventRow[]) {
  const totalCents = BigInt(row.total_cents);
  const base = {
    id: row.id,
    status: row.status,
    total: centsToMajorNumber(totalCents),
    total_cents: Number(totalCents),
    currency: row.currency,
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    items: row.items,
    batch_id: row.batch_id,
    surge_multiplier: Number(row.surge_multiplier),
    cancel_reason: row.cancel_reason,
    timestamps: {
      placed_at: row.placed_at instanceof Date ? row.placed_at.toISOString() : row.placed_at,
      accepted_at:
        row.accepted_at instanceof Date ? row.accepted_at.toISOString() : row.accepted_at,
      ready_at: row.ready_at instanceof Date ? row.ready_at.toISOString() : row.ready_at,
      assigned_at:
        row.assigned_at instanceof Date ? row.assigned_at.toISOString() : row.assigned_at,
      picked_up_at:
        row.picked_up_at instanceof Date ? row.picked_up_at.toISOString() : row.picked_up_at,
      delivered_at:
        row.delivered_at instanceof Date ? row.delivered_at.toISOString() : row.delivered_at,
      cancelled_at:
        row.cancelled_at instanceof Date ? row.cancelled_at.toISOString() : row.cancelled_at,
      updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    },
  };

  if (events !== undefined) {
    return {
      ...base,
      events: events.map((e) => ({
        id: Number(e.id),
        from_status: e.from_status,
        to_status: e.to_status,
        actor_id: e.actor_id,
        actor_role: e.actor_role,
        event_type: e.event_type,
        metadata: e.metadata,
        created_at: e.created_at instanceof Date ? e.created_at.toISOString() : e.created_at,
      })),
    };
  }

  return base;
}

export function orderEventsChannel(orderId: string): string {
  return `order:${orderId}:events`;
}
