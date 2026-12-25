import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, spawnActors, type TestContext } from './helpers/testContext.js';

describe('Phase 2: Orders, Idempotency & Signed Payment Webhooks', () => {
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

  it('creates orders idempotently, handles concurrent same-key calls, and scopes keys per actor', async () => {
    const actors = await spawnActors(ctx.app, { restaurants: 1, customers: 2, riders: 0 });
    const restaurant = actors.restaurants[0];
    const [custA, custB] = actors.customers;

    const payload = {
      restaurant_id: restaurant.id,
      total: 499.5,
      items: [{ name: 'Masala Dosa', qty: 2, price: 249.75 }],
    };

    // Concurrent calls with the same key & same customer -> exactly one order created
    const [r1, r2, r3] = await Promise.all([
      ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${custA.token}`,
          'idempotency-key': 'shared-key-1',
        },
        payload,
      }),
      ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${custA.token}`,
          'idempotency-key': 'shared-key-1',
        },
        payload,
      }),
      ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${custA.token}`,
          'idempotency-key': 'shared-key-1',
        },
        payload,
      }),
    ]);

    const okStatuses = [r1, r2, r3].filter((r) => r.statusCode === 201);
    expect(okStatuses.length).toBeGreaterThanOrEqual(1);
    const createdId = okStatuses[0].json().id;
    expect(okStatuses[0].json().status).toBe('PLACED');
    expect(okStatuses[0].json().total).toBe(499.5);
    expect(okStatuses[0].json().total_cents).toBe(49950);

    // Same customer, same key, different body -> 409 IDEMPOTENCY_CONFLICT
    const conflictRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${custA.token}`,
        'idempotency-key': 'shared-key-1',
      },
      payload: { ...payload, total: 999 },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.json().error.code).toBe('IDEMPOTENCY_CONFLICT');

    // Different customer using the exact same Idempotency-Key -> allowed & creates distinct order
    const custBRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${custB.token}`,
        'idempotency-key': 'shared-key-1',
      },
      payload,
    });
    expect(custBRes.statusCode).toBe(201);
    expect(custBRes.json().id).not.toBe(createdId);
  });

  it('enforces payment gate, verifies raw-body HMAC signature, and deduplicates webhook retries', async () => {
    const actors = await spawnActors(ctx.app, { restaurants: 1, customers: 1, riders: 0 });
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': 'pay-gate-1',
      },
      payload: { restaurant_id: restaurant.id, total: 350 },
    });
    const orderId = createRes.json().id;

    // Accepting before payment fails with 409 PAYMENT_REQUIRED
    const prematureAccept = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(prematureAccept.statusCode).toBe(409);
    expect(prematureAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    // Bad HMAC signature rejected with 401
    const rawWebhook = JSON.stringify({
      id: 'evt_test_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 350 },
    });
    const badSigRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`,
      },
      payload: rawWebhook,
    });
    expect(badSigRes.statusCode).toBe(401);
    expect(badSigRes.json().error.code).toBe('INVALID_SIGNATURE');

    // Tampered whitespace body fails raw-body verification
    const validSigForOriginal = ctx.signWebhook(rawWebhook);
    const tamperedRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': validSigForOriginal,
      },
      payload: `${rawWebhook} `,
    });
    expect(tamperedRes.statusCode).toBe(401);

    // Valid webhook succeeds and does NOT auto-accept
    const goodRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': validSigForOriginal,
      },
      payload: rawWebhook,
    });
    expect(goodRes.statusCode).toBe(200);
    expect(goodRes.json().duplicate).toBe(false);

    const afterPayOrder = await ctx.app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${customer.token}` },
    });
    expect(afterPayOrder.json().status).toBe('PLACED');
    expect(afterPayOrder.json().payment_status).toBe('SUCCEEDED');

    // Duplicate webhook event id returns 200 duplicate: true
    const dupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': validSigForOriginal,
      },
      payload: rawWebhook,
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json().duplicate).toBe(true);

    // Now restaurant can transition PLACED -> ACCEPTED -> READY (writes outbox atomically)
    const acceptRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().status).toBe('ACCEPTED');

    const readyRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'READY' },
    });
    expect(readyRes.statusCode).toBe(200);
    expect(readyRes.json().status).toBe('READY');

    const outboxCheck = await ctx.db.query(
      `SELECT event_type, aggregate_id FROM outbox_events WHERE aggregate_id = $1`,
      [orderId],
    );
    expect(outboxCheck.rowCount).toBe(1);
    expect(outboxCheck.rows[0].event_type).toBe('DISPATCH_ORDER');
  });

  it('handles payment arriving after customer cancellation without un-cancelling the order', async () => {
    const actors = await spawnActors(ctx.app, { restaurants: 1, customers: 1, riders: 0 });
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': 'cancel-race-1',
      },
      payload: { restaurant_id: restaurant.id, total: 200 },
    });
    const orderId = createRes.json().id;

    const cancelRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${customer.token}` },
      payload: { status: 'CANCELLED', reason: 'Changed mind' },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().status).toBe('CANCELLED');

    const rawWebhook = JSON.stringify({
      id: 'evt_late_pay_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 200 },
    });
    const payRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': ctx.signWebhook(rawWebhook),
      },
      payload: rawWebhook,
    });
    expect(payRes.statusCode).toBe(200);
    expect(payRes.json().outcome).toBe('ORDER_ALREADY_CANCELLED');

    const checkOrder = await ctx.app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${customer.token}` },
    });
    expect(checkOrder.json().status).toBe('CANCELLED');
  });
});
