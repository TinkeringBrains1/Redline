import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, requireRoles } from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import type { OrderRow } from '../orders/order.repository.js';
import { answerSupportQuestion } from './gemini.client.js';
import { SupportTools } from './support.tools.js';

const askBodySchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(1000),
});

export async function registerSupportRoutes(app: FastifyInstance): Promise<void> {
  const tools = new SupportTools(app.db, app.redis.command);

  // -------------------------------------------------------------------------
  // POST /api/support/ask — Gemini tool-calling assistant with deterministic fallback
  // -------------------------------------------------------------------------
  app.post(
    '/api/support/ask',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Support'],
        summary: 'Ask AI support about order status or delay reason (tool-grounded, Gemini API)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const body = askBodySchema.parse(request.body);

      const orderRes = await app.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [
        body.order_id,
      ]);
      if (!orderRes.rowCount || orderRes.rowCount === 0) {
        throw new AppError(404, 'NOT_FOUND', `Order ${body.order_id} not found`);
      }
      const order = orderRes.rows[0];

      const { sub: actorId, role } = request.user;
      const authorized =
        role === 'admin' ||
        (role === 'customer' && order.customer_id === actorId) ||
        (role === 'restaurant' && order.restaurant_id === actorId) ||
        (role === 'rider' && order.rider_id === actorId);

      if (!authorized) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
      }

      const response = await answerSupportQuestion(app.env, tools, body.order_id, body.question);
      return reply.code(200).send(response);
    },
  );

  // -------------------------------------------------------------------------
  // GET /api/ops/delays — aggregated delay classifications for ops
  // -------------------------------------------------------------------------
  app.get(
    '/api/ops/delays',
    {
      preHandler: [requireRoles('admin')],
      schema: {
        tags: ['Ops'],
        summary: 'List aggregated AI-classified delay reasons for operations',
        security: [{ bearerAuth: [] }],
      },
    },
    async (_request, reply) => {
      const summary = await app.db.query<{ reason_code: string; count: string }>(
        `SELECT reason_code, COUNT(*)::text AS count
         FROM delay_classifications
         GROUP BY reason_code
         ORDER BY COUNT(*) DESC`,
      );
      const recent = await app.db.query(
        `SELECT id, order_id, reason_code, confidence, explanation, evidence, created_at
         FROM delay_classifications
         ORDER BY created_at DESC
         LIMIT 50`,
      );
      return reply.code(200).send({
        summary: summary.rows.map((r) => ({
          reason_code: r.reason_code,
          count: Number(r.count),
        })),
        recent: recent.rows,
      });
    },
  );
}
