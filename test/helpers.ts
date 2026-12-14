import Stripe from 'stripe';
import { createApp } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';
import { StripeGateway, type CreateSessionInput } from '../src/payments.js';

export const WEBHOOK_SECRET = 'whsec_test_secret_for_unit_tests';
const stripe = new Stripe('sk_test_dummy');

/** Real signature verification, fake (offline) Checkout Session creation. */
export class FakeGateway extends StripeGateway {
  calls: CreateSessionInput[] = [];
  constructor() {
    super('sk_test_dummy', WEBHOOK_SECRET, stripe);
  }
  override async createCheckoutSession(input: CreateSessionInput) {
    this.calls.push(input);
    const id = `cs_test_${this.calls.length}_${input.orderId.slice(0, 8)}`;
    return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
  }
}

export function signedWebhook(event: object) {
  const payload = JSON.stringify(event);
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  return { payload, signature };
}

let eventCounter = 0;
export function stripeEvent(type: string, object: Record<string, unknown>) {
  eventCounter += 1;
  return {
    id: `evt_test_${Date.now()}_${eventCounter}`,
    object: 'event',
    type,
    api_version: '2026-11-18.endive',
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    data: { object },
  };
}

export async function setup() {
  const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://app:app@localhost:5432/payments_test');
  await migrate(db);
  const gateway = new FakeGateway();
  const app = createApp({ db, gateway, publicUrl: 'http://localhost:3000' });
  return { db, gateway, app };
}
