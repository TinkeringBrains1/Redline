import { Redis } from 'ioredis';

export interface RedisClients {
  command: Redis;
  subscriber: Redis;
  close(): Promise<void>;
}

export function createRedisClients(redisUrl: string): RedisClients {
  const commonOptions = {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false,
  };

  const command = new Redis(redisUrl, commonOptions);
  const subscriber = new Redis(redisUrl, commonOptions);

  command.on('error', () => {
    // Logged by health/caller paths; prevents unhandled EventEmitter crashes
  });
  subscriber.on('error', () => {
    // Logged by SSE/caller paths; prevents unhandled EventEmitter crashes
  });

  return {
    command,
    subscriber,
    async close() {
      await Promise.allSettled([command.quit(), subscriber.quit()]);
    },
  };
}

export async function checkRedis(redis: Redis): Promise<void> {
  const res = await redis.ping();
  if (res !== 'PONG') {
    throw new Error(`Unexpected Redis PING response: ${res}`);
  }
}
