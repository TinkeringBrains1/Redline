import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

export const DISPATCH_QUEUE_NAME = 'tomato-dispatch';

export interface DispatchOrderJobData {
  order_id: string;
  attempt: number;
  excluded_rider_ids: string[];
  radius_km: number;
}

export interface OfferTimeoutJobData {
  offer_id: string;
  order_id: string;
  attempt: number;
  excluded_rider_ids: string[];
  radius_km: number;
  /** ISO-8601 deadline copied from dispatch_offers.expires_at. */
  expires_at: string;
}

export interface OfflineSweepJobData {
  triggered_at: string;
}

export type DispatchJobName = 'dispatch-order' | 'offer-timeout' | 'offline-sweep';

export function createBullMqConnection(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
}

export function createDispatchQueue(connection: Redis): Queue {
  return new Queue(DISPATCH_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 5,
      backoff: {
        type: 'exponential',
        delay: 1000,
      },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 1000 },
    },
  });
}

/**
 * BullMQ disallows ':' in custom jobId values on some versions; sanitize deterministically.
 */
export function toJobId(dedupeKey: string): string {
  return dedupeKey.replace(/[^a-zA-Z0-9_-]/g, '_');
}
