import type { Queue } from 'bullmq';
import { withTransaction, type DbPool } from '../../db/pool.js';
import type { AppEnv } from '../../config/env.js';
import {
  toJobId,
  type DispatchOrderJobData,
  type OfferTimeoutJobData,
} from './queues.js';

interface OutboxRow {
  id: string;
  event_type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
  dedupe_key: string;
  attempts: number;
}

export class OutboxRelay {
  private timer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;

  constructor(
    private readonly db: DbPool,
    private readonly queue: Queue,
    private readonly env: AppEnv,
    private readonly pollIntervalMs = 250,
    private readonly reconcileIntervalMs = 5000,
  ) {}

  start(): void {
    this.stopped = false;
    this.scheduleNextPoll(0);
    this.reconcileTimer = setInterval(() => {
      void this.reconcileReadyOrders().catch((err) => {
        console.error(
          JSON.stringify({
            level: 'error',
            msg: 'Outbox reconciler failed',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      });
    }, this.reconcileIntervalMs);
    this.reconcileTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    // Wait briefly if a flush tick is active
    const deadline = Date.now() + 2000;
    while (this.running && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.flushOnce()
        .catch((err) => {
          console.error(
            JSON.stringify({
              level: 'error',
              msg: 'Outbox flushOnce failed',
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        })
        .finally(() => this.scheduleNextPoll(this.pollIntervalMs));
    }, delayMs);
    this.timer.unref();
  }

  /**
   * Claims a batch of pending/failed outbox rows with FOR UPDATE SKIP LOCKED,
   * publishes each to BullMQ with a deterministic jobId, and marks PUBLISHED only after success.
   */
  async flushOnce(batchSize = 25): Promise<number> {
    if (this.running || this.stopped) return 0;
    this.running = true;

    try {
      const claimed = await withTransaction(this.db, async (client) => {
        const res = await client.query<OutboxRow>(
          `UPDATE outbox_events
           SET publish_state = 'PROCESSING',
               attempts = attempts + 1
           WHERE id IN (
             SELECT id FROM outbox_events
             WHERE publish_state IN ('PENDING', 'FAILED')
               AND next_attempt_at <= NOW()
             ORDER BY next_attempt_at ASC, id ASC
             LIMIT $1
             FOR UPDATE SKIP LOCKED
           )
           RETURNING id, event_type, aggregate_id, payload, dedupe_key, attempts`,
          [batchSize],
        );
        return res.rows;
      });

      let publishedCount = 0;

      for (const row of claimed) {
        try {
          if (row.event_type === 'DISPATCH_ORDER') {
            const payload = row.payload as unknown as DispatchOrderJobData;
            await this.queue.add('dispatch-order', payload, {
              jobId: toJobId(row.dedupe_key),
            });
          } else if (row.event_type === 'OFFER_TIMEOUT') {
            const payload = row.payload as unknown as OfferTimeoutJobData;
            const deadlineMs = Date.parse(payload.expires_at);
            // A timeout must occur at the offer's durable DB deadline, even if
            // the outbox relay was unavailable for part of the 30-second window.
            const delayMs = Number.isFinite(deadlineMs)
              ? Math.max(0, deadlineMs - Date.now())
              : this.env.OFFER_TIMEOUT_MS;
            await this.queue.add('offer-timeout', payload, {
              jobId: toJobId(row.dedupe_key),
              delay: delayMs,
            });
          }

          await this.db.query(
            `UPDATE outbox_events
             SET publish_state = 'PUBLISHED',
                 published_at = NOW(),
                 last_error = NULL
             WHERE id = $1`,
            [row.id],
          );
          publishedCount++;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const backoffSeconds = Math.min(60, 2 ** Math.min(row.attempts, 6));
          await this.db.query(
            `UPDATE outbox_events
             SET publish_state = 'FAILED',
                 last_error = $2,
                 next_attempt_at = NOW() + make_interval(secs => $3)
             WHERE id = $1`,
            [row.id, message, backoffSeconds],
          );
        }
      }

      return publishedCount;
    } finally {
      this.running = false;
    }
  }

  /**
   * Defence in depth: re-emits dispatch outbox events for READY unassigned orders
   * that have no active pending offer and no pending/processing outbox event.
   */
  async reconcileReadyOrders(): Promise<number> {
    const res = await this.db.query<{ id: string; max_attempt: number }>(
      `SELECT o.id,
              COALESCE((SELECT MAX(d.attempt_number) FROM dispatch_offers d WHERE d.order_id = o.id), 0) AS max_attempt
       FROM orders o
       WHERE o.status = 'READY'
         AND o.rider_id IS NULL
         AND o.ready_at < NOW() - INTERVAL '3 seconds'
         AND NOT EXISTS (
           SELECT 1 FROM dispatch_offers d
           WHERE d.order_id = o.id AND d.status = 'PENDING' AND d.expires_at > NOW()
         )
         AND NOT EXISTS (
           SELECT 1 FROM outbox_events oe
           WHERE oe.aggregate_id = o.id::text
             AND oe.event_type = 'DISPATCH_ORDER'
             AND oe.publish_state IN ('PENDING', 'PROCESSING')
         )
       LIMIT 50`,
    );

    let emitted = 0;
    for (const row of res.rows) {
      const nextAttempt = Number(row.max_attempt) + 1;

      // Reconciliation is an ongoing recovery mechanism, not a fixed number
      // of attempts. Include a time bucket so a previously published recovery
      // event does not suppress future recovery after a worker outage.
      const dedupeKey = `dispatch:${row.id}:reconcile:${nextAttempt}:${Math.floor(Date.now() / this.reconcileIntervalMs)}`;
      const inserted = await this.db.query(
        `INSERT INTO outbox_events (event_type, aggregate_id, payload, dedupe_key)
         VALUES ('DISPATCH_ORDER', $1, $2::jsonb, $3)
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [
          row.id,
          JSON.stringify({
            order_id: row.id,
            attempt: nextAttempt,
            excluded_rider_ids: [],
            radius_km: this.env.DISPATCH_MAX_RADIUS_KM,
          }),
          dedupeKey,
        ],
      );
      if (inserted.rowCount && inserted.rowCount > 0) {
        emitted++;
      }
    }
    return emitted;
  }
}
