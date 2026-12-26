import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REDIS_KEYS } from '../src/common/geo.js';
import { createTestContext, spawnActors, type TestContext } from './helpers/testContext.js';

async function createReadyOrder(
  ctx: TestContext,
  customerToken: string,
  restaurantId: string,
  restaurantToken: string,
  key: string,
): Promise<string> {
  const createRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: {
      authorization: `Bearer ${customerToken}`,
      'idempotency-key': key,
    },
    payload: { restaurant_id: restaurantId, total: 250 },
  });
  const orderId = createRes.json().id;

  const rawWebhook = JSON.stringify({
    id: `evt_${key}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: 250 },
  });
  await ctx.app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: {
      'content-type': 'application/json',
      'x-signature': ctx.signWebhook(rawWebhook),
    },
    payload: rawWebhook,
  });

  await ctx.app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/status`,
    headers: { authorization: `Bearer ${restaurantToken}` },
    payload: { status: 'ACCEPTED' },
  });

  await ctx.app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/status`,
    headers: { authorization: `Bearer ${restaurantToken}` },
    payload: { status: 'READY' },
  });

  return orderId;
}

describe('Phase 3 (G1): Dispatch Races, Capacity Invariants & Outbox Recovery', () => {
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

  it('20 riders race to accept one order: exactly one wins', async () => {
    const actors = await spawnActors(ctx.app, {
      riders: 20,
      restaurants: 1,
      customers: 1,
      rider_capacity: 2,
    });
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    // All 20 riders online
    await Promise.all(
      actors.riders.map((r) =>
        ctx.app.inject({
          method: 'POST',
          url: `/api/riders/${r.id}/location`,
          headers: { authorization: `Bearer ${r.token}` },
          payload: { lat: 12.9716, lng: 77.5946 },
        }),
      ),
    );

    const orderId = await createReadyOrder(
      ctx,
      customer.token,
      restaurant.id,
      restaurant.token,
      'race-20-riders',
    );

    // Seed 20 offer records (simulating stale/competing offers from a partial unique bypass)
    // and verify the accept transaction + unique accepted index allow exactly one winner.
    const offerIds: Array<{ riderId: string; token: string; offerId: string }> = [];
    await ctx.db.query('DROP INDEX IF EXISTS idx_dispatch_offers_one_pending_per_order');
    try {
      for (const r of actors.riders) {
        const res = await ctx.db.query<{ id: string }>(
          `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt_number, expires_at)
           VALUES ($1, $2, 'PENDING', 1, NOW() + INTERVAL '30 seconds')
           RETURNING id`,
          [orderId, r.id],
        );
        offerIds.push({ riderId: r.id, token: r.token, offerId: res.rows[0].id });
      }

      const results = await Promise.all(
        offerIds.map(({ riderId, token, offerId }) =>
          ctx.app.inject({
            method: 'POST',
            url: `/api/riders/${riderId}/offers/${offerId}/accept`,
            headers: { authorization: `Bearer ${token}` },
          }),
        ),
      );

      const winners = results.filter((r) => r.statusCode === 200);
      const losers = results.filter((r) => r.statusCode === 409);
      expect(winners.length).toBe(1);
      expect(losers.length).toBe(19);
    } finally {
      await ctx.db.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_offers_one_pending_per_order
         ON dispatch_offers (order_id) WHERE status = 'PENDING'`,
      );
    }
  });

  it('one capacity-1 rider races two offers: exactly one succeeds', async () => {
    const actors = await spawnActors(ctx.app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      rider_capacity: 1,
    });
    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });

    const order1 = await createReadyOrder(ctx, customer.token, restaurant.id, restaurant.token, 'cap1-o1');
    const order2 = await createReadyOrder(ctx, customer.token, restaurant.id, restaurant.token, 'cap1-o2');

    const offer1 = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt_number, expires_at)
         VALUES ($1, $2, 'PENDING', 1, NOW() + INTERVAL '30 seconds') RETURNING id`,
        [order1, rider.id],
      )
    ).rows[0].id;
    const offer2 = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt_number, expires_at)
         VALUES ($1, $2, 'PENDING', 1, NOW() + INTERVAL '30 seconds') RETURNING id`,
        [order2, rider.id],
      )
    ).rows[0].id;

    // GET /api/riders/:id/offers returns exact offer_id/order_id keys
    const listRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/riders/${rider.id}/offers`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(listRes.statusCode).toBe(200);
    const listedOffers = listRes.json().offers as Array<Record<string, unknown>>;
    expect(listedOffers.length).toBe(2);
    for (const o of listedOffers) {
      expect(Object.keys(o).sort()).toEqual(['offer_id', 'order_id']);
    }

    const [a1, a2] = await Promise.all([
      ctx.app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offers/${offer1}/accept`,
        headers: { authorization: `Bearer ${rider.token}` },
      }),
      ctx.app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offers/${offer2}/accept`,
        headers: { authorization: `Bearer ${rider.token}` },
      }),
    ]);

    const codes = [a1.statusCode, a2.statusCode].sort();
    expect(codes).toEqual([200, 409]);

    const riderRow = await ctx.db.query<{ active_order_count: number }>(
      'SELECT active_order_count FROM riders WHERE id = $1',
      [rider.id],
    );
    expect(riderRow.rows[0].active_order_count).toBe(1);
  });

  it('offer acceptance races its timeout: exactly one terminal outcome', async () => {
    const actors = await spawnActors(ctx.app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      rider_capacity: 2,
    });
    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });

    const orderId = await createReadyOrder(ctx, customer.token, restaurant.id, restaurant.token, 'race-timeout');
    const offerId = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt_number, expires_at)
         VALUES ($1, $2, 'PENDING', 1, NOW() + INTERVAL '30 seconds') RETURNING id`,
        [orderId, rider.id],
      )
    ).rows[0].id;

    // Make the deadline due so this is a genuine accept-vs-timeout race.
    await ctx.db.query(
      `UPDATE dispatch_offers SET expires_at = NOW() WHERE id = $1`,
      [offerId],
    );

    const [acceptRes, timeoutRes] = await Promise.all([
      ctx.app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
        headers: { authorization: `Bearer ${rider.token}` },
      }),
      ctx.worker.handleOfferTimeout({
        offer_id: offerId,
        order_id: orderId,
        attempt: 1,
        excluded_rider_ids: [rider.id],
        radius_km: 5,
        expires_at: new Date().toISOString(),
      }),
    ]);

    const offerRow = await ctx.db.query<{ status: string }>(
      'SELECT status FROM dispatch_offers WHERE id = $1',
      [offerId],
    );
    expect(['ACCEPTED', 'EXPIRED']).toContain(offerRow.rows[0].status);

    if (offerRow.rows[0].status === 'ACCEPTED') {
      expect(acceptRes.statusCode).toBe(200);
      expect(timeoutRes.expired).toBe(false);
    } else {
      expect(acceptRes.statusCode).toBe(409);
      expect(timeoutRes.expired).toBe(true);
    }
  });

  it('never expires a pending offer before its durable deadline', async () => {
    const actors = await spawnActors(ctx.app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      rider_capacity: 2,
    });
    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    const orderId = await createReadyOrder(
      ctx,
      customer.token,
      restaurant.id,
      restaurant.token,
      'deadline-guard',
    );
    const offerId = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt_number, expires_at)
         VALUES ($1, $2, 'PENDING', 1, NOW() + INTERVAL '30 seconds') RETURNING id`,
        [orderId, rider.id],
      )
    ).rows[0].id;

    const timeout = await ctx.worker.handleOfferTimeout({
      offer_id: offerId,
      order_id: orderId,
      attempt: 1,
      excluded_rider_ids: [rider.id],
      radius_km: 5,
      expires_at: new Date(Date.now() + 30_000).toISOString(),
    });
    expect(timeout.expired).toBe(false);

    const offer = await ctx.db.query<{ status: string }>(
      'SELECT status FROM dispatch_offers WHERE id = $1',
      [offerId],
    );
    expect(offer.rows[0].status).toBe('PENDING');
  });

  it('skips stale nearest GEO riders without heartbeat and selects a farther online rider', async () => {
    const actors = await spawnActors(ctx.app, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    const [staleRider, liveRider] = actors.riders;
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    // Put staleRider right at the restaurant in GEO, but NO heartbeat key
    const restPos = await ctx.db.query<{ lat: number; lng: number }>(
      'SELECT lat, lng FROM restaurants WHERE id = $1',
      [restaurant.id],
    );
    await ctx.redis.command.geoadd(
      REDIS_KEYS.ridersGeo,
      restPos.rows[0].lng,
      restPos.rows[0].lat,
      staleRider.id,
    );

    // Put liveRider ~2km away with a valid heartbeat
    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${liveRider.id}/location`,
      headers: { authorization: `Bearer ${liveRider.token}` },
      payload: {
        lat: restPos.rows[0].lat + 0.018,
        lng: restPos.rows[0].lng,
      },
    });

    const orderId = await createReadyOrder(ctx, customer.token, restaurant.id, restaurant.token, 'stale-geo-1');

    const result = await ctx.worker.handleDispatchOrder({
      order_id: orderId,
      attempt: 1,
      excluded_rider_ids: [],
      radius_km: 5,
    });

    expect(result.offered).toBe(true);
    expect(result.rider_id).toBe(liveRider.id);
  });

  it('outbox reconciles a READY order after a worker crash', async () => {
    const actors = await spawnActors(ctx.app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      rider_capacity: 2,
    });
    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });

    const orderId = await createReadyOrder(ctx, customer.token, restaurant.id, restaurant.token, 'crash-recovery');

    // Outbox has pending DISPATCH_ORDER; flushOnce publishes it to BullMQ
    const published = await ctx.relay.flushOnce();
    expect(published).toBeGreaterThanOrEqual(1);

    const outbox = await ctx.db.query<{ publish_state: string }>(
      `SELECT publish_state FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'DISPATCH_ORDER'`,
      [orderId],
    );
    expect(outbox.rows[0].publish_state).toBe('PUBLISHED');
  });
});
