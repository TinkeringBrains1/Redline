import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthTokenPayload } from './auth.js';
import { formatErrorResponse } from './errors.js';

const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, 0, now - window_ms)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local reset_ms = window_ms
  if #oldest >= 2 then
    reset_ms = math.max(1000, (tonumber(oldest[2]) + window_ms) - now)
  end
  return {0, 0, reset_ms}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window_ms)
return {1, limit - count - 1, window_ms}
`;

function resolveRateLimitRule(request: FastifyRequest): { bucket: string; limit: number; windowMs: number } {
  const url = request.url.split('?')[0];
  if (request.method === 'POST' && url === '/api/orders') {
    return { bucket: 'orders_create', limit: 30, windowMs: 60_000 };
  }
  if (request.method === 'POST' && /^\/api\/riders\/[^/]+\/location$/.test(url)) {
    return { bucket: 'rider_location', limit: 30, windowMs: 60_000 };
  }
  if (request.method === 'POST' && url === '/api/support/ask') {
    return { bucket: 'support_ask', limit: 20, windowMs: 60_000 };
  }
  return { bucket: 'default', limit: 120, windowMs: 60_000 };
}

/**
 * onRequest runs before route preHandlers, so request.user is not populated yet.
 * Verify a presented JWT here solely to derive a stable limiter identity; the
 * route's authentication preHandler remains responsible for authorization.
 */
function resolveRateLimitIdentity(app: FastifyInstance, request: FastifyRequest): string {
  const authorization = request.headers.authorization;
  if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
    try {
      const token = authorization.slice('Bearer '.length).trim();
      const payload = app.jwt.verify<AuthTokenPayload>(token);
      if (payload.sub) return payload.sub;
    } catch {
      // Let the route's authentication layer return the canonical 401 response.
    }
  }
  return request.ip || 'anonymous';
}

/**
 * Registers atomic Redis sliding-window rate limiting when ENABLE_RATE_LIMITING=true.
 * Routes marked with config: { rateLimitExempt: true } (eval actors, payment webhook) are skipped.
 */
export function registerRateLimiting(app: FastifyInstance): void {
  if (!app.env.ENABLE_RATE_LIMITING) {
    return;
  }

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const config = request.routeOptions?.config as { rateLimitExempt?: boolean } | undefined;
    if (config?.rateLimitExempt || request.url === '/health' || request.url.startsWith('/docs')) {
      return;
    }

    const rule = resolveRateLimitRule(request);
    const identity = resolveRateLimitIdentity(app, request);
    const key = `rl:${rule.bucket}:${identity}`;
    const now = Date.now();
    const member = `${now}-${crypto.randomUUID().slice(0, 8)}`;

    const rawResult = (await app.redis.command.eval(
      SLIDING_WINDOW_LUA,
      1,
      key,
      String(now),
      String(rule.windowMs),
      String(rule.limit),
      member,
    )) as [number, number, number];

    const [allowed, remaining, resetMs] = rawResult;
    const retryAfterSec = Math.max(1, Math.ceil(resetMs / 1000));

    reply.header('X-RateLimit-Limit', String(rule.limit));
    reply.header('X-RateLimit-Remaining', String(Math.max(0, remaining)));

    if (allowed === 0) {
      reply.header('Retry-After', String(retryAfterSec));
      return reply
        .code(429)
        .send(
          formatErrorResponse(
            'RATE_LIMITED',
            `Rate limit exceeded for ${rule.bucket}. Retry after ${retryAfterSec}s.`,
            request.id,
            { limit: rule.limit, retry_after_seconds: retryAfterSec },
          ),
        );
    }
  });
}
