import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';

export async function registerSwagger(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Live API',
        version: '2.0.0',
        description:
          'Order dispatch, payment-gated fulfilment, live SSE tracking, and Gemini-backed AI support backend.',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
      tags: [
        { name: 'Ops', description: 'Health and operational monitoring' },
        { name: 'Eval', description: 'Automated evaluation hooks (ENABLE_EVAL_HOOKS=true)' },
        { name: 'Orders', description: 'Order lifecycle and idempotent creation' },
        { name: 'Payments', description: 'Signed payment webhooks' },
        { name: 'Riders', description: 'Location ingestion and offer management' },
        { name: 'Tracking', description: 'Real-time SSE tracking gateway' },
        { name: 'Support', description: 'AI support with grounded tool calls' },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });
}
