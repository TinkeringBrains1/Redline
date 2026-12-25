import type { FastifyInstance } from 'fastify';
import { checkPostgres } from '../../db/pool.js';
import { checkRedis } from '../../db/redis.js';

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
}
