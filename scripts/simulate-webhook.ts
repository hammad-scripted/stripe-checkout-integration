/**
 * Sends a correctly signed Stripe webhook to the local server, for demos and manual testing
 * without the Stripe CLI.  Usage:
 *   npx tsx scripts/simulate-webhook.ts <orderId> [checkout.session.completed|checkout.session.expired]
 * With a real Stripe test account, prefer: stripe listen --forward-to localhost:3000/webhooks/stripe
 */
import Stripe from 'stripe';
import pg from 'pg';

const [orderId, type = 'checkout.session.completed'] = process.argv.slice(2);
if (!orderId) throw new Error('usage: simulate-webhook.ts <orderId> [eventType]');
const secret = process.env.STRIPE_WEBHOOK_SECRET ?? '';
const url = `${process.env.PUBLIC_URL ?? 'http://localhost:3000'}/webhooks/stripe`;

const db = new pg.Client({ connectionString: process.env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/payments' });
await db.connect();
const { rows } = await db.query('SELECT total_cents, currency, stripe_session_id FROM orders WHERE id = $1', [orderId]);
await db.end();
if (!rows[0]) throw new Error(`order ${orderId} not found`);

const event = {
  id: `evt_sim_${Date.now()}`,
  object: 'event',
  type,
  created: Math.floor(Date.now() / 1000),
  livemode: false,
  data: {
    object: {
      id: rows[0].stripe_session_id,
      object: 'checkout.session',
      amount_total: rows[0].total_cents,
      currency: rows[0].currency,
      payment_status: type === 'checkout.session.completed' ? 'paid' : 'unpaid',
      payment_intent: `pi_sim_${Date.now()}`,
      metadata: { orderId },
    },
  },
};
const payload = JSON.stringify(event);
const signature = new Stripe('sk_test_unused').webhooks.generateTestHeaderString({ payload, secret });
const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature }, body: payload });
console.log(res.status, await res.text());
