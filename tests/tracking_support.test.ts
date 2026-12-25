import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, spawnActors, type TestContext } from './helpers/testContext.js';

describe('Phase 4: Live Tracking Tokens & Grounded AI Support', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext();
  });

  beforeEach(async () => {
    await ctx.reset();
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('issues order-scoped tracking tokens and rejects access for unrelated customers', async () => {
    const actors = await spawnActors(ctx.app, { restaurants: 1, customers: 2, riders: 0 });
    const restaurant = actors.restaurants[0];
    const [custA, custB] = actors.customers;

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${custA.token}`,
        'idempotency-key': 'track-tok-1',
      },
      payload: { restaurant_id: restaurant.id, total: 180 },
    });
    const orderId = createRes.json().id;

    const okTok = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/tracking-token`,
      headers: { authorization: `Bearer ${custA.token}` },
    });
    expect(okTok.statusCode).toBe(200);
    expect(okTok.json().token).toBeTruthy();

    const forbiddenTok = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/tracking-token`,
      headers: { authorization: `Bearer ${custB.token}` },
    });
    expect(forbiddenTok.statusCode).toBe(403);
  });

  it('AI support always reports exact DB status and persists delay classification', async () => {
    const actors = await spawnActors(ctx.app, { restaurants: 1, customers: 1, riders: 0 });
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': 'support-1',
      },
      payload: { restaurant_id: restaurant.id, total: 420 },
    });
    const orderId = createRes.json().id;

    // Backdate placed_at by 5 minutes so PAYMENT_PENDING delay is classified
    await ctx.db.query(
      `UPDATE orders SET placed_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`,
      [orderId],
    );

    const supportRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${customer.token}` },
      payload: {
        order_id: orderId,
        question: 'Where is my order and why is it late?',
      },
    });
    expect(supportRes.statusCode).toBe(200);
    const body = supportRes.json();
    expect(body.order_status).toBe('PLACED');
    expect(body.answer).toContain('PLACED');
    expect(body.delay_classification.reason_code).toBe('PAYMENT_PENDING');
    expect(Array.isArray(body.tool_calls)).toBe(true);
    expect(body.tool_calls.length).toBeGreaterThanOrEqual(3);

    const persisted = await ctx.db.query(
      'SELECT reason_code FROM delay_classifications WHERE order_id = $1',
      [orderId],
    );
    expect(persisted.rowCount).toBeGreaterThanOrEqual(1);
    expect(persisted.rows[0].reason_code).toBe('PAYMENT_PENDING');
  });
});
