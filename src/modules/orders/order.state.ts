import type { ActorRole } from '../../common/auth.js';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function isLegalTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export interface TransitionAuthInput {
  from: OrderStatus;
  to: OrderStatus;
  role: ActorRole;
  actorId: string;
  customerId: string;
  restaurantId: string;
  riderId: string | null;
}

export interface TransitionAuthResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Enforces actor-role ownership for every legal state transition.
 */
export function authorizeTransition(input: TransitionAuthInput): TransitionAuthResult {
  const { from, to, role, actorId, customerId, restaurantId, riderId } = input;

  if (role === 'admin') {
    return { allowed: true };
  }

  if (to === 'ACCEPTED') {
    if (role !== 'restaurant' || actorId !== restaurantId) {
      return { allowed: false, reason: 'Only the owning restaurant or admin may accept an order' };
    }
    return { allowed: true };
  }

  if (to === 'READY') {
    if (role !== 'restaurant' || actorId !== restaurantId) {
      return { allowed: false, reason: 'Only the owning restaurant or admin may mark an order READY' };
    }
    return { allowed: true };
  }

  if (to === 'PICKED_UP' || to === 'DELIVERED') {
    if (role !== 'rider') {
      return { allowed: false, reason: `Only the assigned rider or admin may mark an order ${to}` };
    }
    if (!riderId || actorId !== riderId) {
      return { allowed: false, reason: 'Rider is not assigned to this order' };
    }
    return { allowed: true };
  }

  if (to === 'CANCELLED') {
    if (role === 'customer') {
      if (actorId !== customerId) {
        return { allowed: false, reason: 'Customer does not own this order' };
      }
      if (from !== 'PLACED' && from !== 'ACCEPTED') {
        return { allowed: false, reason: 'Customers may only cancel before the order is READY' };
      }
      return { allowed: true };
    }
    if (role === 'restaurant') {
      if (actorId !== restaurantId) {
        return { allowed: false, reason: 'Restaurant does not own this order' };
      }
      if (from === 'PICKED_UP' || from === 'DELIVERED' || from === 'CANCELLED') {
        return { allowed: false, reason: `Restaurant cannot cancel an order in ${from} status` };
      }
      return { allowed: true };
    }
    return { allowed: false, reason: 'Riders cannot cancel orders' };
  }

  return { allowed: false, reason: 'Unauthorized status transition' };
}
