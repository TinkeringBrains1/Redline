import { buildApp } from './app.js';
import { getEnv } from './config/env.js';
import { createPool } from './db/pool.js';
import { createRedisClients } from './db/redis.js';
import { DispatchWorker } from './modules/dispatch/dispatch.worker.js';
import { OutboxRelay } from './modules/dispatch/outbox.relay.js';
import { createBullMqConnection, createDispatchQueue } from './modules/dispatch/queues.js';

async function main(): Promise<void> {
  const env = getEnv();
  const role = env.PROCESS_ROLE;

  const runApi = role === 'all' || role === 'api';
  const runRelay = role === 'all' || role === 'relay';
  const runWorker = role === 'all' || role === 'worker';

  const db = createPool(env.DATABASE_URL);
  const redis = createRedisClients(env.REDIS_URL);
  const bullQueueConn = runRelay || runWorker ? createBullMqConnection(env.REDIS_URL) : null;
  const bullWorkerConn = runWorker ? createBullMqConnection(env.REDIS_URL) : null;
  const queue = bullQueueConn ? createDispatchQueue(bullQueueConn) : null;

  const app = runApi ? await buildApp({ env, db, redis }) : null;
  const relay = runRelay && queue ? new OutboxRelay(db, queue, env) : null;
  const worker =
    runWorker && queue && bullWorkerConn
      ? new DispatchWorker(db, redis.command, queue, bullWorkerConn, env)
      : null;

  const shutdown = async (signal: string) => {
    console.log(JSON.stringify({ level: 'info', msg: 'Shutting down gracefully', signal, role }));
    const tasks: Promise<unknown>[] = [];
    if (worker) tasks.push(worker.stop());
    if (relay) tasks.push(relay.stop());
    if (app) tasks.push(app.close());
    await Promise.allSettled(tasks);

    const cleanup: Promise<unknown>[] = [];
    if (queue) cleanup.push(queue.close());
    if (bullWorkerConn) cleanup.push(bullWorkerConn.quit());
    if (bullQueueConn) cleanup.push(bullQueueConn.quit());
    cleanup.push(redis.close());
    cleanup.push(db.end());
    await Promise.allSettled(cleanup);

    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  if (relay) relay.start();
  if (worker) worker.start();

  if (app) {
    await app.listen({ host: env.HOST, port: env.PORT });
    app.log.info(
      {
        role,
        docs: `http://${env.HOST === '0.0.0.0' ? 'localhost' : env.HOST}:${env.PORT}/docs`,
        evalHooks: env.ENABLE_EVAL_HOOKS,
        relay: Boolean(relay),
        worker: Boolean(worker),
      },
      'Tomato Live started',
    );
  } else {
    console.log(
      JSON.stringify({
        level: 'info',
        msg: 'Tomato Live background process started',
        role,
        relay: Boolean(relay),
        worker: Boolean(worker),
      }),
    );
  }
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
