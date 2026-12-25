import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { loadEnv, type AppEnv } from '../../src/config/env.js';
import { createPool, type DbPool } from '../../src/db/pool.js';
import { createRedisClients, type RedisClients } from '../../src/db/redis.js';
import { DispatchWorker } from '../../src/modules/dispatch/dispatch.worker.js';
import { OutboxRelay } from '../../src/modules/dispatch/outbox.relay.js';
import {
  createBullMqConnection,
  createDispatchQueue,
} from '../../src/modules/dispatch/queues.js';
import { signWebhookPayload } from '../../src/modules/payments/webhook.routes.js';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';

export interface TestContext {
  env: AppEnv;
  app: FastifyInstance;
  db: DbPool;
  redis: RedisClients;
  queue: Queue;
  relay: OutboxRelay;
  worker: DispatchWorker;
  bullQueueConn: Redis;
  bullWorkerConn: Redis;
  reset(): Promise<void>;
  close(): Promise<void>;
  signWebhook(rawBody: string, timestamp?: number): string;
}

export async function createTestContext(
  envOverrides: Record<string, string | undefined> = {},
): Promise<TestContext> {
  const env = loadEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    ENABLE_EVAL_HOOKS: 'true',
    PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
    OFFER_TIMEOUT_MS: '15000',
    RIDER_HEARTBEAT_TTL_SECONDS: '60',
    GEMINI_API_KEY: '',
    ENABLE_BATCHING: 'false',
    ENABLE_SURGE: 'false',
    ENABLE_RATE_LIMITING: 'false',
    ...envOverrides,
  });

  const db = createPool(env.DATABASE_URL);
  const redis = createRedisClients(env.REDIS_URL);
  const bullQueueConn = createBullMqConnection(env.REDIS_URL);
  const bullWorkerConn = createBullMqConnection(env.REDIS_URL);
  const queue = createDispatchQueue(bullQueueConn);

  const app = await buildApp({ env, db, redis, logger: false });
  await app.ready();

  const relay = new OutboxRelay(db, queue, env, 100, 1000);
  const worker = new DispatchWorker(db, redis.command, queue, bullWorkerConn, env);

  const reset = async () => {
    await db.query(`
      TRUNCATE TABLE
        delay_classifications,
        outbox_events,
        dispatch_offers,
        payment_events,
        idempotency_keys,
        order_events,
        orders,
        riders,
        customers,
        restaurants
      RESTART IDENTITY CASCADE;
    `);
    await redis.command.flushdb();
  };

  const close = async () => {
    await worker.stop();
    await relay.stop();
    await app.close();
    await queue.close();
    await bullWorkerConn.quit();
    await bullQueueConn.quit();
    await redis.close();
    await db.end();
  };

  const signWebhook = (rawBody: string, timestamp = Math.floor(Date.now() / 1000)) =>
    signWebhookPayload(env.PAYMENT_WEBHOOK_SECRET, timestamp, rawBody);

  return {
    env,
    app,
    db,
    redis,
    queue,
    relay,
    worker,
    bullQueueConn,
    bullWorkerConn,
    reset,
    close,
    signWebhook,
  };
}

export interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

export async function spawnActors(
  app: FastifyInstance,
  opts: {
    riders?: number;
    restaurants?: number;
    customers?: number;
    near?: { lat: number; lng: number };
    rider_capacity?: number;
  } = {},
): Promise<EvalActorsResponse> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: {
      riders: opts.riders ?? 1,
      restaurants: opts.restaurants ?? 1,
      customers: opts.customers ?? 1,
      near: opts.near ?? { lat: 12.9716, lng: 77.5946 },
      rider_capacity: opts.rider_capacity ?? 2,
    },
  });
  if (res.statusCode !== 200) {
    throw new Error(`spawnActors failed: ${res.statusCode} ${res.body}`);
  }
  return res.json<EvalActorsResponse>();
}
