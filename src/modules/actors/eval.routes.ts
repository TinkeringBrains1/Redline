import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { signActorToken } from '../../common/auth.js';
import { withTransaction } from '../../db/pool.js';

const evalActorsBodySchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

function jitter(base: number, delta = 0.005): number {
  return base + (Math.random() - 0.5) * 2 * delta;
}

export async function registerEvalRoutes(app: FastifyInstance): Promise<void> {
  if (!app.env.ENABLE_EVAL_HOOKS) {
    return;
  }

  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval'],
        summary: 'Create riders, restaurants, and customers near a coordinate for automated testing',
      },
      config: {
        rateLimitExempt: true,
      },
    },
    async (request, reply) => {
      const body = evalActorsBodySchema.parse(request.body);

      const created = await withTransaction(app.db, async (client) => {
        const riders: Array<{ id: string; token: string; capacity: number }> = [];
        const restaurants: Array<{ id: string; token: string }> = [];
        const customers: Array<{ id: string; token: string }> = [];

        for (let i = 0; i < body.restaurants; i++) {
          const res = await client.query<{ id: string }>(
            `INSERT INTO restaurants (name, lat, lng)
             VALUES ($1, $2, $3)
             RETURNING id`,
            [
              `Eval Restaurant ${i + 1}`,
              jitter(body.near.lat, 0.003),
              jitter(body.near.lng, 0.003),
            ],
          );
          const id = res.rows[0].id;
          restaurants.push({
            id,
            token: signActorToken(app, id, 'restaurant'),
          });
        }

        for (let i = 0; i < body.customers; i++) {
          const res = await client.query<{ id: string }>(
            `INSERT INTO customers (name)
             VALUES ($1)
             RETURNING id`,
            [`Eval Customer ${i + 1}`],
          );
          const id = res.rows[0].id;
          customers.push({
            id,
            token: signActorToken(app, id, 'customer'),
          });
        }

        for (let i = 0; i < body.riders; i++) {
          const res = await client.query<{ id: string; capacity: number }>(
            `INSERT INTO riders (name, capacity, active_order_count, is_online)
             VALUES ($1, $2, 0, FALSE)
             RETURNING id, capacity`,
            [`Eval Rider ${i + 1}`, body.rider_capacity],
          );
          const row = res.rows[0];
          riders.push({
            id: row.id,
            token: signActorToken(app, row.id, 'rider'),
            capacity: row.capacity,
          });
        }

        return { riders, restaurants, customers };
      });

      return reply.code(200).send(created);
    },
  );
}
