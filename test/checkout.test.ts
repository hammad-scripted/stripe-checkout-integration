import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setup, signedWebhook, stripeEvent } from './helpers.js';

const ctx = await setup();
const { app, db, gateway } = ctx;

beforeAll(async () => {
  await db.query('SELECT 1');
});
beforeEach(async () => {
  await db.query('TRUNCATE orders, stripe_event CASCADE');
  gateway.calls = [];
});
afterAll(async () => {
  await db.end();
});

async function createOrder() {
  const res = await request(app)
    .post('/api/checkout')
    .send({ email: 'priya@example.com', items: [{ productId: 'coffee-beans-250g', quantity: 2 }, { productId: 'pour-over-kit', quantity: 1 }] });
  expect(res.status).toBe(201);
  return res.body as { orderId: string; checkoutUrl: string; totalCents: number };
}

function sessionObject(orderId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `cs_test_${orderId.slice(0, 8)}`,
    object: 'checkout.session',
    amount_total: 49900 * 2 + 129900,
    currency: 'inr',
    payment_status: 'paid',
    payment_intent: `pi_test_${orderId.slice(0, 8)}`,
    metadata: { orderId },
    ...overrides,
  };
}

async function sendWebhook(event: object) {
  const { payload, signature } = signedWebhook(event);
  return request(app)
    .post('/webhooks/stripe')
    .set('Content-Type', 'application/json')
    .set('Stripe-Signature', signature)
    .send(payload);
}

async function statusOf(orderId: string) {
  const res = await request(app).get(`/api/orders/${orderId}`);
  return res.body.status as string;
}

describe('POST /api/checkout', () => {
  it('prices the order from the database and creates a Checkout Session', async () => {
    const order = await createOrder();

    expect(order.totalCents).toBe(229_700);
    expect(order.checkoutUrl).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]!.lines).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Single-origin coffee beans', unitAmount: 49_900, quantity: 2 })]),
    );
    expect(await statusOf(order.orderId)).toBe('pending');
  });

  it('ignores any price the client tries to send', async () => {
    const res = await request(app)
      .post('/api/checkout')
      .send({ email: 'a@b.co', items: [{ productId: 'pour-over-kit', quantity: 1, price: 1 }] });
    expect(res.status).toBe(201);
    expect(res.body.totalCents).toBe(129_900);
  });

  it('merges duplicate lines for the same product', async () => {
    const res = await request(app)
      .post('/api/checkout')
      .send({ email: 'a@b.co', items: [{ productId: 'cold-brew-bottle', quantity: 1 }, { productId: 'cold-brew-bottle', quantity: 2 }] });
    expect(res.body.totalCents).toBe(89_900 * 3);
    expect(gateway.calls[0]!.lines).toHaveLength(1);
  });

  it('rejects unknown products and bad input', async () => {
    const unknown = await request(app).post('/api/checkout').send({ email: 'a@b.co', items: [{ productId: 'nope', quantity: 1 }] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toContain('nope');

    const invalid = await request(app).post('/api/checkout').send({ email: 'not-an-email', items: [] });
    expect(invalid.status).toBe(400);
    expect(invalid.body.issues).toHaveProperty('email');
    expect(gateway.calls).toHaveLength(0);
  });
});

describe('POST /webhooks/stripe', () => {
  it('rejects requests without a valid signature', async () => {
    const order = await createOrder();
    const forged = JSON.stringify(stripeEvent('checkout.session.completed', sessionObject(order.orderId)));
    const res = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', 't=1,v1=deadbeef')
      .send(forged);
    expect(res.status).toBe(400);
    expect(await statusOf(order.orderId)).toBe('pending');
  });

  it('marks the order paid when checkout completes', async () => {
    const order = await createOrder();
    const res = await sendWebhook(stripeEvent('checkout.session.completed', sessionObject(order.orderId)));
    expect(res.body.outcome).toBe('applied');

    const details = await request(app).get(`/api/orders/${order.orderId}`);
    expect(details.body.status).toBe('paid');
    expect(details.body.paid_at).not.toBeNull();
    expect(details.body.history.map((h: { to: string }) => h.to)).toEqual(['pending', 'paid']);
  });

  it('handles the same event delivered twice only once', async () => {
    const order = await createOrder();
    const event = stripeEvent('checkout.session.completed', sessionObject(order.orderId));
    expect((await sendWebhook(event)).body.outcome).toBe('applied');
    expect((await sendWebhook(event)).body.outcome).toBe('duplicate');

    const { rows } = await db.query("SELECT count(*)::int AS n FROM order_event WHERE order_id = $1 AND to_status = 'paid'", [order.orderId]);
    expect(rows[0].n).toBe(1);
  });

  it('survives a burst of concurrent duplicate deliveries', async () => {
    const order = await createOrder();
    const event = stripeEvent('checkout.session.completed', sessionObject(order.orderId));
    const results = await Promise.all(Array.from({ length: 5 }, () => sendWebhook(event)));
    const outcomes = results.map((r) => r.body.outcome).sort();
    expect(outcomes.filter((o) => o === 'applied')).toHaveLength(1);
    expect(await statusOf(order.orderId)).toBe('paid');
  });

  it('does not let a late "expired" event undo a payment', async () => {
    const order = await createOrder();
    await sendWebhook(stripeEvent('checkout.session.completed', sessionObject(order.orderId)));
    const late = await sendWebhook(stripeEvent('checkout.session.expired', sessionObject(order.orderId, { payment_status: 'unpaid' })));
    expect(late.body.outcome).toBe('no-op');
    expect(await statusOf(order.orderId)).toBe('paid');
  });

  it('waits for delayed payment methods before marking paid', async () => {
    const order = await createOrder();
    await sendWebhook(stripeEvent('checkout.session.completed', sessionObject(order.orderId, { payment_status: 'unpaid' })));
    expect(await statusOf(order.orderId)).toBe('pending');

    await sendWebhook(stripeEvent('checkout.session.async_payment_succeeded', sessionObject(order.orderId)));
    expect(await statusOf(order.orderId)).toBe('paid');
  });

  it('fails the order if Stripe collected a different amount', async () => {
    const order = await createOrder();
    await sendWebhook(stripeEvent('checkout.session.completed', sessionObject(order.orderId, { amount_total: 100 })));
    expect(await statusOf(order.orderId)).toBe('failed');
  });

  it('marks abandoned checkouts as expired and full refunds as refunded', async () => {
    const abandoned = await createOrder();
    await sendWebhook(stripeEvent('checkout.session.expired', sessionObject(abandoned.orderId, { payment_status: 'unpaid' })));
    expect(await statusOf(abandoned.orderId)).toBe('expired');

    const refunded = await createOrder();
    await sendWebhook(stripeEvent('checkout.session.completed', sessionObject(refunded.orderId)));
    await sendWebhook(stripeEvent('charge.refunded', { id: 'ch_1', object: 'charge', refunded: true, payment_intent: `pi_test_${refunded.orderId.slice(0, 8)}`, metadata: {} }));
    expect(await statusOf(refunded.orderId)).toBe('refunded');
  });

  it('acknowledges events it does not care about', async () => {
    const res = await sendWebhook(stripeEvent('customer.created', { id: 'cus_1', object: 'customer', metadata: {} }));
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('ignored');
  });
});
