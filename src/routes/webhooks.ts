import express, { Router } from 'express';
import type Stripe from 'stripe';
import type { Logger } from 'pino';
import type { Db } from '../db.js';
import { inTransaction } from '../db.js';
import type { PaymentGateway } from '../payments.js';
import { transition, type OrderStatus } from '../orders.js';

type Tx = Parameters<Parameters<typeof inTransaction>[1]>[0];

/**
 * Stripe webhook endpoint.
 * 1. Verifies the signature against the raw body (so nobody can fake a "paid" event).
 * 2. Records the event id; a duplicate delivery is acknowledged and skipped.
 * 3. Applies the order status change in the same transaction, so a crash can't leave
 *    an event marked as handled without its effect (or the other way round).
 */
export function webhookRouter(db: Db, gateway: PaymentGateway, log: Logger): Router {
  const router = Router();

  router.post('/stripe', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    const signature = req.header('stripe-signature');
    let event: Stripe.Event;
    try {
      if (!signature) throw new Error('missing Stripe-Signature header');
      event = gateway.verifyWebhook(req.body as Buffer, signature);
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'rejected webhook with invalid signature');
      res.status(400).json({ error: 'Invalid signature' });
      return;
    }

    const outcome = await inTransaction(db, async (tx) => {
      const candidate = await orderIdOf(tx, event);
      const orderId = candidate && (await orderExists(tx, candidate)) ? candidate : null;
      const inserted = await tx.query(
        'INSERT INTO stripe_event (id, type, order_id) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
        [event.id, event.type, orderId],
      );
      if (inserted.rowCount === 0) return 'duplicate';
      if (!orderId) return 'ignored';
      return (await applyEvent(tx, event, orderId)) ? 'applied' : 'no-op';
    });

    log.info({ eventId: event.id, type: event.type, outcome }, 'stripe webhook');
    res.json({ received: true, outcome });
  });

  return router;
}

async function orderExists(tx: Tx, orderId: string): Promise<boolean> {
  const { rowCount } = await tx.query('SELECT 1 FROM orders WHERE id = $1', [orderId]);
  return (rowCount ?? 0) > 0;
}

/**
 * Finds our order for an event. Checkout Sessions carry our orderId in metadata.
 * Charges (refunds) are matched through the PaymentIntent id saved when the order was paid.
 */
async function orderIdOf(tx: Tx, event: Stripe.Event): Promise<string | null> {
  const object = event.data.object as {
    object?: string;
    metadata?: Record<string, string> | null;
    payment_intent?: string | { id: string } | null;
  };
  const id = object.metadata?.orderId;
  if (id && /^[0-9a-f-]{36}$/i.test(id)) return id;

  if (object.object === 'charge' && object.payment_intent) {
    const pi = typeof object.payment_intent === 'string' ? object.payment_intent : object.payment_intent.id;
    const { rows } = await tx.query<{ id: string }>('SELECT id FROM orders WHERE payment_intent_id = $1', [pi]);
    return rows[0]?.id ?? null;
  }
  return null;
}

async function applyEvent(tx: Tx, event: Stripe.Event, orderId: string): Promise<boolean> {
  const move = (to: OrderStatus, reason: string, paymentIntentId?: string | null) =>
    transition(tx, orderId, to, reason, { paymentIntentId });

  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object;
      // Cards are paid at this point. Bank debits and similar can still be "unpaid"
      // and will send async_payment_succeeded/failed later.
      if (session.payment_status !== 'paid') return false;
      if (!(await amountMatches(tx, orderId, session))) {
        return move('failed', `amount mismatch: Stripe charged ${session.amount_total}`);
      }
      return move('paid', 'checkout completed', paymentIntentIdOf(session));
    }
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object;
      if (!(await amountMatches(tx, orderId, session))) {
        return move('failed', `amount mismatch: Stripe charged ${session.amount_total}`);
      }
      return move('paid', 'delayed payment succeeded', paymentIntentIdOf(session));
    }
    case 'checkout.session.async_payment_failed':
      return move('failed', 'delayed payment failed');
    case 'checkout.session.expired':
      return move('expired', 'checkout session expired');
    case 'charge.refunded': {
      const charge = event.data.object;
      // Only a full refund closes the order; partial refunds are recorded by Stripe.
      return charge.refunded ? move('refunded', 'charge fully refunded') : false;
    }
    default:
      return false;
  }
}

function paymentIntentIdOf(session: Stripe.Checkout.Session): string | null {
  const pi = session.payment_intent;
  return typeof pi === 'string' ? pi : (pi?.id ?? null);
}

/** Defence in depth: the amount Stripe collected must equal what we computed. */
async function amountMatches(tx: Tx, orderId: string, session: Stripe.Checkout.Session): Promise<boolean> {
  const { rows } = await tx.query<{ total_cents: number; currency: string }>(
    'SELECT total_cents, currency FROM orders WHERE id = $1',
    [orderId],
  );
  const order = rows[0];
  return !!order && session.amount_total === order.total_cents && session.currency === order.currency;
}
