import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';

export type ActorRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthTokenPayload {
  sub: string;
  role: ActorRole;
  scope?: 'api' | 'tracking';
  order_id?: string;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AuthTokenPayload;
    user: AuthTokenPayload;
  }
}

export function signActorToken(
  app: FastifyInstance,
  actorId: string,
  role: ActorRole,
  expiresIn?: string,
): string {
  return app.jwt.sign(
    { sub: actorId, role, scope: 'api' },
    expiresIn ? { expiresIn } : undefined,
  );
}

export function signTrackingToken(
  app: FastifyInstance,
  actorId: string,
  role: ActorRole,
  orderId: string,
  ttlSeconds: number,
): string {
  return app.jwt.sign(
    { sub: actorId, role, scope: 'tracking', order_id: orderId },
    { expiresIn: ttlSeconds },
  );
}

export async function authenticate(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  try {
    await request.jwtVerify();
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or missing Bearer token');
  }
}

export function requireRoles(...allowed: ActorRole[]) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await authenticate(request, reply);
    if (!allowed.includes(request.user.role)) {
      throw new AppError(403, 'FORBIDDEN', `Role '${request.user.role}' is not allowed for this action`, {
        allowed_roles: allowed,
      });
    }
  };
}
