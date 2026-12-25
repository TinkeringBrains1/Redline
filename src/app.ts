import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerErrorHandlers } from './common/errors.js';
import { registerRateLimiting } from './common/rateLimit.js';
import { registerSwagger } from './common/swagger.js';
import { getEnv, type AppEnv } from './config/env.js';
import { createPool, type DbPool } from './db/pool.js';
import { createRedisClients, type RedisClients } from './db/redis.js';
import { registerEvalRoutes } from './modules/actors/eval.routes.js';
import { registerHealthRoutes } from './modules/ops/health.routes.js';
import { registerOrderRoutes } from './modules/orders/order.routes.js';
import { registerPaymentWebhookRoutes } from './modules/payments/webhook.routes.js';
import { registerRiderRoutes } from './modules/riders/rider.routes.js';
import { registerSupportRoutes } from './modules/support/support.routes.js';
import { registerTrackingRoutes } from './modules/tracking/tracking.routes.js';

declare module 'fastify' {
  interface FastifyInstance {
    env: AppEnv;
    db: DbPool;
    redis: RedisClients;
  }
}

export interface BuildAppOptions {
  env?: AppEnv;
  db?: DbPool;
  redis?: RedisClients;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const env = options.env ?? getEnv();
  const db = options.db ?? createPool(env.DATABASE_URL);
  const redis = options.redis ?? createRedisClients(env.REDIS_URL);
  const ownsDb = !options.db;
  const ownsRedis = !options.redis;

  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            level: env.LOG_LEVEL,
          },
    genReqId: (req) => {
      const existing = req.headers['x-request-id'];
      if (typeof existing === 'string' && existing.length > 0 && existing.length <= 128) {
        return existing;
      }
      return `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    },
    trustProxy: true,
  });

  app.decorate('env', env);
  app.decorate('db', db);
  app.decorate('redis', redis);

  await app.register(cors, { origin: true });
  await app.register(jwt, {
    secret: env.JWT_SECRET,
    sign: { expiresIn: env.JWT_EXPIRES_IN },
  });

  registerErrorHandlers(app);
  registerRateLimiting(app);
  await registerSwagger(app);

  // Phase 1 routes
  await registerHealthRoutes(app);
  await registerEvalRoutes(app);

  // Phase 2 routes
  await registerOrderRoutes(app);
  await registerPaymentWebhookRoutes(app);

  // Phase 3 routes
  await registerRiderRoutes(app);

  // Phase 4 routes
  await registerTrackingRoutes(app);
  await registerSupportRoutes(app);

  // Graceful cleanup of owned resources
  app.addHook('onClose', async () => {
    const tasks: Promise<unknown>[] = [];
    if (ownsRedis) {
      tasks.push(redis.close());
    }
    if (ownsDb) {
      tasks.push(db.end());
    }
    await Promise.allSettled(tasks);
  });

  return app;
}
