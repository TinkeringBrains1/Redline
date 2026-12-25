import { createHmac } from 'node:crypto';

const BASE_URL = process.env.SIM_BASE_URL ?? 'http://127.0.0.1:3000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const NUM_ORDERS = Number(process.env.SIM_ORDERS ?? 200);
const NUM_RIDERS = Number(process.env.SIM_RIDERS ?? 100);
const NUM_RESTAURANTS = Number(process.env.SIM_RESTAURANTS ?? 20);
const CITY_CENTER = { lat: 12.9716, lng: 77.5946 };

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

interface ActorsResponse {
  riders: Actor[];
  restaurants: Actor[];
  customers: Actor[];
}

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', WEBHOOK_SECRET)
    .update(`${t}.${rawBody}`)
    .digest('hex');
  return `t=${t},v1=${v1}`;
}

async function apiJson<T>(
  path: string,
  options: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(options.headers ?? {}),
  };
  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]);
}

async function run(): Promise<void> {
  console.log(
    `Starting Tomato Live simulator: ${NUM_ORDERS} orders, ${NUM_RIDERS} riders, ${NUM_RESTAURANTS} restaurants against ${BASE_URL}`,
  );

  // 1. Create actors via eval hook
  const actorsRes = await apiJson<ActorsResponse>('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_ORDERS,
      near: CITY_CENTER,
      rider_capacity: 2,
    },
  });
  if (actorsRes.status !== 200) {
    throw new Error(`Failed to spawn eval actors: ${actorsRes.status} ${JSON.stringify(actorsRes.data)}`);
  }

  const { riders, restaurants, customers } = actorsRes.data;

  // 2. Initialize rider positions and send initial pings
  const riderPositions = riders.map(() => ({
    lat: CITY_CENTER.lat + (Math.random() - 0.5) * 0.04,
    lng: CITY_CENTER.lng + (Math.random() - 0.5) * 0.04,
  }));

  await Promise.all(
    riders.map((rider, i) =>
      apiJson(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: { ...riderPositions[i], speed_mps: 7 },
      }),
    ),
  );

  // Periodic moving rider pings every 5 seconds
  let stopPinging = false;
  const pingInterval = setInterval(() => {
    if (stopPinging) return;
    void Promise.allSettled(
      riders.map((rider, i) => {
        riderPositions[i].lat += (Math.random() - 0.5) * 0.001;
        riderPositions[i].lng += (Math.random() - 0.5) * 0.001;
        return apiJson(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          token: rider.token,
          body: { ...riderPositions[i], speed_mps: 6 + Math.random() * 3 },
        });
      }),
    );
  }, 5000);

  // 3. Create orders, pay via signed webhook, accept, and mark READY
  const readyAtByOrder = new Map<string, number>();
  const orderIds: string[] = [];
  const orderRestaurantToken = new Map<string, string>();
  const orderCustomerToken = new Map<string, string>();

  const BATCH_SIZE = 20;
  for (let start = 0; start < NUM_ORDERS; start += BATCH_SIZE) {
    const end = Math.min(NUM_ORDERS, start + BATCH_SIZE);
    await Promise.all(
      Array.from({ length: end - start }, async (_, offset) => {
        const i = start + offset;
        const customer = customers[i];
        const restaurant = restaurants[i % restaurants.length];
        const total = 150 + (i % 400);

        const created = await apiJson<{ id: string }>('/api/orders', {
          method: 'POST',
          token: customer.token,
          headers: { 'idempotency-key': `sim-order-${Date.now()}-${i}` },
          body: {
            restaurant_id: restaurant.id,
            total,
            dropoff: {
              lat: CITY_CENTER.lat + (Math.random() - 0.5) * 0.03,
              lng: CITY_CENTER.lng + (Math.random() - 0.5) * 0.03,
            },
          },
        });
        if (created.status !== 201) return;
        const orderId = created.data.id;
        orderIds.push(orderId);
        orderRestaurantToken.set(orderId, restaurant.token);
        orderCustomerToken.set(orderId, customer.token);

        const webhookBody = JSON.stringify({
          id: `sim_evt_${orderId}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: total },
        });
        const webhookRes = await fetch(`${BASE_URL}/api/payments/webhook`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-signature': signWebhook(webhookBody),
          },
          body: webhookBody,
        });
        if (!webhookRes.ok) {
          console.error(`Webhook failed for ${orderId}: ${webhookRes.status} ${await webhookRes.text()}`);
          return;
        }

        const acceptRes = await apiJson(`/api/orders/${orderId}/status`, {
          method: 'POST',
          token: restaurant.token,
          body: { status: 'ACCEPTED' },
        });
        if (acceptRes.status !== 200) {
          console.error(`ACCEPT failed for ${orderId}: ${acceptRes.status} ${JSON.stringify(acceptRes.data)}`);
          return;
        }

        readyAtByOrder.set(orderId, Date.now());
        const readyRes = await apiJson(`/api/orders/${orderId}/status`, {
          method: 'POST',
          token: restaurant.token,
          body: { status: 'READY' },
        });
        if (readyRes.status !== 200) {
          console.error(`READY failed for ${orderId}: ${readyRes.status} ${JSON.stringify(readyRes.data)}`);
          return;
        }
      }),
    );
  }

  console.log(`Created & marked READY: ${orderIds.length}/${NUM_ORDERS} orders. Polling rider offers...`);

  // 4. Riders poll offers, accept, pick up, and deliver
  const dispatchLatenciesMs: number[] = [];
  const riderLoad = new Map<string, number>();
  const orderAssignments = new Map<string, string>();
  let doubleAssignments = 0;
  let capacityViolations = 0;
  let deliveredCount = 0;

  const deadline = Date.now() + 90_000;
  while (deliveredCount < orderIds.length && Date.now() < deadline) {
    await Promise.allSettled(
      riders.map(async (rider) => {
        const offersRes = await apiJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
          `/api/riders/${rider.id}/offers`,
          { token: rider.token },
        );
        if (offersRes.status !== 200) return;

        for (const offer of offersRes.data.offers) {
          const acceptRes = await apiJson<{ accepted?: boolean; order_ids?: string[] }>(
            `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
            { method: 'POST', token: rider.token },
          );
          if (acceptRes.status !== 200) {
            if (acceptRes.status !== 409) {
              console.error(
                `ACCEPT offer failed for rider ${rider.id}, offer ${offer.offer_id}: ${acceptRes.status} ${JSON.stringify(acceptRes.data)}`,
              );
            }
            continue;
          }

          const assignedOrderIds = acceptRes.data.order_ids ?? [offer.order_id];
          const currentLoad = (riderLoad.get(rider.id) ?? 0) + assignedOrderIds.length;
          riderLoad.set(rider.id, currentLoad);
          if (currentLoad > (rider.capacity ?? 2)) {
            capacityViolations++;
          }

          for (const oid of assignedOrderIds) {
            if (orderAssignments.has(oid) && orderAssignments.get(oid) !== rider.id) {
              doubleAssignments++;
            }
            orderAssignments.set(oid, rider.id);
            const readyAt = readyAtByOrder.get(oid);
            if (readyAt) dispatchLatenciesMs.push(Date.now() - readyAt);

            // Transition PICKED_UP -> DELIVERED
            const pickupRes = await apiJson(`/api/orders/${oid}/status`, {
              method: 'POST',
              token: rider.token,
              body: { status: 'PICKED_UP' },
            });
            if (pickupRes.status === 200) {
              const deliverRes = await apiJson(`/api/orders/${oid}/status`, {
                method: 'POST',
                token: rider.token,
                body: { status: 'DELIVERED' },
              });
              if (deliverRes.status === 200) {
                deliveredCount++;
                riderLoad.set(rider.id, Math.max(0, (riderLoad.get(rider.id) ?? 1) - 1));
              }
            }
          }
        }
      }),
    );

    await new Promise((r) => setTimeout(r, 400));
  }

  stopPinging = true;
  clearInterval(pingInterval);

  const sortedLatencies = [...dispatchLatenciesMs].sort((a, b) => a - b);
  console.log('\n=== Tomato Live Simulation Report ===');
  console.log(`Orders created:       ${orderIds.length}/${NUM_ORDERS}`);
  console.log(`Orders assigned:      ${orderAssignments.size}`);
  console.log(`Orders delivered:     ${deliveredCount}`);
  console.log(`Double assignments:   ${doubleAssignments} (target: 0)`);
  console.log(`Capacity violations:  ${capacityViolations} (target: 0)`);
  console.log(`Dispatch latency p50: ${percentile(sortedLatencies, 50)} ms`);
  console.log(`Dispatch latency p95: ${percentile(sortedLatencies, 95)} ms`);

  if (doubleAssignments > 0 || capacityViolations > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
