import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { parseAmountToCents } from '../../common/money.js';
import { withTransaction } from '../../db/pool.js';
import { orderEventsChannel } from '../orders/order.repository.js';

const webhookBodySchema = z.object({
  id: z.string().min(1).max(256),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.union([z.number().nonnegative(), z.string()]).optional(),
    amount_cents: z.number().int().nonnegative().optional(),
  }),
});

export function signWebhookPayload(secret: string, timestamp: number, rawBody: string | Buffer): string {
  const payload = Buffer.concat([
    Buffer.from(`${timestamp}.`, 'utf8'),
    Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8'),
  ]);
  const v1 = createHmac('sha256', secret).update(payload).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

function parseSignatureHeader(headerValue: string): { timestamp: number; signatureHex: string } {
  const parts = headerValue.split(',').map((p) => p.trim());
  let tStr: string | undefined;
  let v1: string | undefined;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (k === 't') tStr = v;
    if (k === 'v1') v1 = v;
  }

  if (!tStr || !v1 || !/^\d+$/.test(tStr) || !/^[0-9a-fA-F]{64}$/.test(v1)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed X-Signature header');
  }

  return { timestamp: Number(tStr), signatureHex: v1.toLowerCase() };
}

function verifyWebhookSignature(
  secret: string,
  headerValue: string | undefined,
  rawBody: Buffer,
  maxAgeSeconds: number,
): void {
  if (!headerValue) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing X-Signature header');
  }

  const { timestamp, signatureHex } = parseSignatureHeader(headerValue);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestamp) > maxAgeSeconds) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature timestamp outside allowed window', {
      max_age_seconds: maxAgeSeconds,
    });
  }

  const signedPayload = Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody]);
  const expectedHex = createHmac('sha256', secret).update(signedPayload).digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(signatureHex, 'hex');
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
  }
}

export async function registerPaymentWebhookRoutes(app: FastifyInstance): Promise<void> {
  // Encapsulated scope so raw-body parsing applies cleanly to this webhook route
  await app.register(async function paymentWebhookScope(scoped) {
    scoped.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (_request, body, done) => {
        done(null, body);
      },
    );

    scoped.post(
      '/api/payments/webhook',
      {
        schema: {
          tags: ['Payments'],
          summary: 'Receive signed payment provider webhook (HMAC-SHA256 over <t>.<raw body>)',
        },
        config: {
          rateLimitExempt: true,
        },
      },
      async (request, reply) => {
        const rawBody = request.body;
        if (!Buffer.isBuffer(rawBody)) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Expected raw JSON request body');
        }

        const signatureHeader = request.headers['x-signature'];
        verifyWebhookSignature(
          app.env.PAYMENT_WEBHOOK_SECRET,
          typeof signatureHeader === 'string' ? signatureHeader : undefined,
          rawBody,
          app.env.PAYMENT_WEBHOOK_MAX_AGE_SECONDS,
        );

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody.toString('utf8'));
        } catch {
          throw new AppError(400, 'VALIDATION_ERROR', 'Malformed JSON body');
        }

        const event = webhookBodySchema.parse(parsedJson);
        const amountCents =
          event.data.amount_cents !== undefined
            ? BigInt(event.data.amount_cents)
            : event.data.amount !== undefined
              ? parseAmountToCents(event.data.amount)
              : null;

        const outcome = await withTransaction(app.db, async (client) => {
          // Idempotent insert by provider event_id
          const insertRes = await client.query(
            `INSERT INTO payment_events (
               event_id, order_id, event_type, amount_cents, raw_payload, signature_valid, outcome
             )
             VALUES ($1, $2, $3, $4, $5::jsonb, TRUE, 'PROCESSING')
             ON CONFLICT (event_id) DO NOTHING`,
            [
              event.id,
              event.data.order_id,
              event.type,
              amountCents !== null ? amountCents.toString() : null,
              JSON.stringify(parsedJson),
            ],
          );

          if (!insertRes.rowCount || insertRes.rowCount === 0) {
            return { duplicate: true, status: 'DUPLICATE_IGNORED' as const, orderId: event.data.order_id };
          }

          // Lock order row for payment/cancellation race safety
          const orderRes = await client.query<{
            id: string;
            status: string;
            payment_status: string;
            total_cents: string;
          }>('SELECT id, status, payment_status, total_cents FROM orders WHERE id = $1 FOR UPDATE', [
            event.data.order_id,
          ]);

          if (!orderRes.rowCount || orderRes.rowCount === 0) {
            await client.query(
              `UPDATE payment_events SET outcome = 'ORDER_NOT_FOUND' WHERE event_id = $1`,
              [event.id],
            );
            throw new AppError(404, 'NOT_FOUND', `Order ${event.data.order_id} not found`);
          }

          const order = orderRes.rows[0];
          const expectedCents = BigInt(order.total_cents);

          if (event.type === 'payment.succeeded') {
            if (amountCents !== null && amountCents !== expectedCents) {
              await client.query(
                `UPDATE payment_events SET outcome = 'AMOUNT_MISMATCH' WHERE event_id = $1`,
                [event.id],
              );
              throw new AppError(409, 'CONFLICT', 'Payment amount does not match order total', {
                expected_cents: Number(expectedCents),
                received_cents: Number(amountCents),
              });
            }

            if (order.status === 'CANCELLED') {
              await client.query(
                `UPDATE payment_events SET outcome = 'ORDER_ALREADY_CANCELLED' WHERE event_id = $1`,
                [event.id],
              );
              await client.query(
                `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
                 VALUES ($1, $2, $2, 'payment_webhook', 'admin', 'PAYMENT_SUCCEEDED_AFTER_CANCEL', $3::jsonb)`,
                [order.id, order.status, JSON.stringify({ event_id: event.id })],
              );
              return { duplicate: false, status: 'ORDER_ALREADY_CANCELLED' as const, orderId: order.id };
            }

            // Policy choice (v2.0): payment success sets payment_status=SUCCEEDED
            // and makes PLACED -> ACCEPTED legal for the restaurant. Does NOT auto-accept.
            await client.query(
              `UPDATE orders
               SET payment_status = 'SUCCEEDED', updated_at = NOW()
               WHERE id = $1`,
              [order.id],
            );
            await client.query(
              `UPDATE payment_events SET outcome = 'SUCCEEDED' WHERE event_id = $1`,
              [event.id],
            );
            await client.query(
              `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
               VALUES ($1, $2, $2, 'payment_webhook', 'admin', 'PAYMENT_SUCCEEDED', $3::jsonb)`,
              [
                order.id,
                order.status,
                JSON.stringify({
                  event_id: event.id,
                  amount_cents: amountCents !== null ? Number(amountCents) : Number(expectedCents),
                }),
              ],
            );

            return { duplicate: false, status: 'SUCCEEDED' as const, orderId: order.id };
          }

          // payment.failed
          if (order.payment_status === 'PENDING' && order.status === 'PLACED') {
            await client.query(
              `UPDATE orders SET payment_status = 'FAILED', updated_at = NOW() WHERE id = $1`,
              [order.id],
            );
          }
          await client.query(
            `UPDATE payment_events SET outcome = 'FAILED' WHERE event_id = $1`,
            [event.id],
          );
          await client.query(
            `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
             VALUES ($1, $2, $2, 'payment_webhook', 'admin', 'PAYMENT_FAILED', $3::jsonb)`,
            [order.id, order.status, JSON.stringify({ event_id: event.id })],
          );

          return { duplicate: false, status: 'FAILED' as const, orderId: order.id };
        });

        if (!outcome.duplicate) {
          await app.redis.command
            .publish(
              orderEventsChannel(outcome.orderId),
              JSON.stringify({
                type: 'payment',
                order_id: outcome.orderId,
                payment_status: outcome.status,
                ts: new Date().toISOString(),
              }),
            )
            .catch(() => {});
        }

        return reply.code(200).send({
          received: true,
          duplicate: outcome.duplicate,
          outcome: outcome.status,
        });
      },
    );
  });
}
