import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'INVALID_SIGNATURE'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'INVALID_STATE_TRANSITION'
  | 'PAYMENT_REQUIRED'
  | 'ORDER_ALREADY_ASSIGNED'
  | 'RIDER_AT_CAPACITY'
  | 'RIDER_OFFLINE'
  | 'OFFER_EXPIRED'
  | 'RATE_LIMITED'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly details: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface ErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
}

export function formatErrorResponse(
  code: ErrorCode,
  message: string,
  requestId: string,
  details: Record<string, unknown> = {},
): ErrorEnvelope {
  return {
    error: {
      code,
      message,
      details,
      request_id: requestId,
    },
  };
}

export function registerErrorHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    reply
      .code(404)
      .send(
        formatErrorResponse(
          'NOT_FOUND',
          `Route ${request.method} ${request.url} not found`,
          request.id,
        ),
      );
  });

  app.setErrorHandler(
    (err: FastifyError | AppError | ZodError, request: FastifyRequest, reply: FastifyReply) => {
      if (err instanceof AppError) {
        return reply
          .code(err.statusCode)
          .send(formatErrorResponse(err.code, err.message, request.id, err.details));
      }

      if (err instanceof ZodError) {
        return reply.code(400).send(
          formatErrorResponse('VALIDATION_ERROR', 'Request validation failed', request.id, {
            issues: err.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
              code: i.code,
            })),
          }),
        );
      }

      // Fastify schema validation error
      if ('validation' in err && err.validation) {
        return reply.code(400).send(
          formatErrorResponse('VALIDATION_ERROR', err.message, request.id, {
            validation: err.validation,
          }),
        );
      }

      // Fastify JWT errors
      if (err.code && err.code.startsWith('FST_JWT_')) {
        return reply
          .code(401)
          .send(formatErrorResponse('UNAUTHORIZED', 'Invalid or missing auth token', request.id));
      }

      // Malformed JSON body
      if (err.code === 'FST_ERR_CTP_INVALID_JSON_BODY') {
        return reply
          .code(400)
          .send(formatErrorResponse('VALIDATION_ERROR', 'Malformed JSON body', request.id));
      }

      request.log.error({ err }, 'Unhandled error');
      const status =
        typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500
          ? err.statusCode
          : 500;
      const code: ErrorCode = status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : 'INTERNAL_ERROR';
      const message = status === 500 ? 'Internal server error' : err.message;
      return reply.code(status).send(formatErrorResponse(code, message, request.id));
    },
  );
}
