import type { FastifyInstance } from 'fastify';
import { requireRoles } from '../../common/auth.js';
import { checkPostgres } from '../../db/pool.js';
import { checkRedis } from '../../db/redis.js';
import { computeSurgeMultiplier } from '../dispatch/bonus.js';
import { z } from 'zod';

const surgeQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  radius_km: z.coerce.number().positive().max(20).optional().default(2),
});

export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/health',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Liveness and dependency readiness check',
      },
    },
    async (_request, reply) => {
      const checks: Record<string, string> = {
        postgres: 'ok',
        redis: 'ok',
      };
      let healthy = true;

      try {
        await checkPostgres(app.db);
      } catch (err) {
        healthy = false;
        checks.postgres = err instanceof Error ? err.message : 'unavailable';
      }

      try {
        await checkRedis(app.redis.command);
      } catch (err) {
        healthy = false;
        checks.redis = err instanceof Error ? err.message : 'unavailable';
      }

      const status = healthy ? 200 : 503;
      return reply.code(status).send({
        status: healthy ? 'ok' : 'degraded',
        role: app.env.PROCESS_ROLE,
        checks,
        flags: {
          eval_hooks: app.env.ENABLE_EVAL_HOOKS,
          batching: app.env.ENABLE_BATCHING,
          surge: app.env.ENABLE_SURGE,
          rate_limiting: app.env.ENABLE_RATE_LIMITING,
        },
        timestamp: new Date().toISOString(),
      });
    },
  );

  app.get(
    '/api/ops/surge',
    {
      preHandler: [requireRoles('admin')],
      schema: {
        tags: ['Ops'],
        summary: 'Compute current demand/supply surge snapshot for a coordinate',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const q = surgeQuerySchema.parse(request.query);
      const snapshot = await computeSurgeMultiplier(
        app.db,
        app.redis.command,
        { lat: q.lat, lng: q.lng },
        q.radius_km,
      );
      return reply.code(200).send({
        surge_enabled: app.env.ENABLE_SURGE,
        ...snapshot,
      });
    },
  );
}
