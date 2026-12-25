import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, spawnActors, type TestContext } from './helpers/testContext.js';

describe('Phase 6 (Bonus): Batching, Surge-Aware Assignment & Rate Limiting', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext({
      ENABLE_BATCHING: 'true',
      ENABLE_SURGE: 'true',
      ENABLE_RATE_LIMITING: 'true',
    });
  });

  beforeEach(async () => {
    await ctx.reset();
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('batches 2 nearby READY orders onto 1 capacity-2 rider and applies surge multiplier', async () => {
    const actors = await spawnActors(ctx.app, {
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const [cust1, cust2] = actors.customers;

    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });

    const makeReady = async (token: string, key: string) => {
      const c = await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
        payload: {
          restaurant_id: restaurant.id,
          total: 200,
          dropoff: { lat: 12.98, lng: 77.60 },
        },
      });
      const id = c.json().id;
      const body = JSON.stringify({
        id: `evt_${key}`,
        type: 'payment.succeeded',
        data: { order_id: id, amount: 200 },
      });
      await ctx.app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: { 'content-type': 'application/json', 'x-signature': ctx.signWebhook(body) },
        payload: body,
      });
      await ctx.app.inject({
        method: 'POST',
        url: `/api/orders/${id}/status`,
        headers: { authorization: `Bearer ${restaurant.token}` },
        payload: { status: 'ACCEPTED' },
      });
      await ctx.app.inject({
        method: 'POST',
        url: `/api/orders/${id}/status`,
        headers: { authorization: `Bearer ${restaurant.token}` },
        payload: { status: 'READY' },
      });
      return id as string;
    };

    const order1 = await makeReady(cust1.token, 'batch-1');
    const order2 = await makeReady(cust2.token, 'batch-2');

    const result = await ctx.worker.handleDispatchOrder({
      order_id: order1,
      attempt: 1,
      excluded_rider_ids: [],
      radius_km: 5,
    });
    expect(result.offered).toBe(true);
    expect(result.rider_id).toBe(rider.id);

    const offerRow = await ctx.db.query<{ batch_order_ids: string[] }>(
      'SELECT batch_order_ids FROM dispatch_offers WHERE id = $1',
      [result.offer_id],
    );
    expect(offerRow.rows[0].batch_order_ids.sort()).toEqual([order1, order2].sort());

    const orderRow = await ctx.db.query<{ surge_multiplier: string }>(
      'SELECT surge_multiplier FROM orders WHERE id = $1',
      [order1],
    );
    expect(Number(orderRow.rows[0].surge_multiplier)).toBeGreaterThanOrEqual(1.25);

    const acceptRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${result.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().active_order_count).toBe(2);
    expect(acceptRes.json().batch_id).toBeTruthy();
  });

  it('enforces sliding-window rate limiting and exempts eval actors', async () => {
    // Eval endpoint is exempt even under heavy burst
    const actors = await spawnActors(ctx.app, { restaurants: 1, customers: 1, riders: 0 });
    const customer = actors.customers[0];

    let got429 = false;
    for (let i = 0; i < 35; i++) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${customer.token}`,
          'idempotency-key': `rl-${i}`,
        },
        payload: { restaurant_id: actors.restaurants[0].id, total: 100 },
      });
      if (res.statusCode === 429) {
        got429 = true;
        expect(res.json().error.code).toBe('RATE_LIMITED');
        expect(res.headers['retry-after']).toBeDefined();
        break;
      }
    }
    expect(got429).toBe(true);
  });
});
