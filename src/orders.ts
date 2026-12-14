import type pg from 'pg';

export type OrderStatus = 'pending' | 'paid' | 'failed' | 'expired' | 'refunded';

/**
 * Allowed status changes. Stripe can deliver events late or out of order
 * (e.g. "expired" after "paid"), so anything not listed here is ignored instead of applied.
 */
const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ['paid', 'failed', 'expired'],
  failed: ['paid'], // a delayed payment method can still succeed later
  paid: ['refunded'],
  expired: [],
  refunded: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export interface OrderRow {
  id: string;
  email: string;
  status: OrderStatus;
  total_cents: number;
  currency: string;
  stripe_session_id: string | null;
  payment_intent_id: string | null;
  paid_at: Date | null;
  created_at: Date;
}

type Queryable = Pick<pg.PoolClient, 'query'>;

/**
 * Moves an order to a new status if the transition is allowed, and records why.
 * Locks the row so two webhooks for the same order can't interleave.
 * Returns true if the status changed.
 */
export async function transition(
  db: Queryable,
  orderId: string,
  to: OrderStatus,
  reason: string,
  extra: { paymentIntentId?: string | null } = {},
): Promise<boolean> {
  const { rows } = await db.query<{ status: OrderStatus }>(
    'SELECT status FROM orders WHERE id = $1 FOR UPDATE',
    [orderId],
  );
  const from = rows[0]?.status;
  if (!from || !canTransition(from, to)) return false;

  await db.query(
    `UPDATE orders
        SET status = $2,
            paid_at = CASE WHEN $2 = 'paid' THEN now() ELSE paid_at END,
            payment_intent_id = COALESCE($3, payment_intent_id),
            updated_at = now()
      WHERE id = $1`,
    [orderId, to, extra.paymentIntentId ?? null],
  );
  await db.query(
    'INSERT INTO order_event (order_id, from_status, to_status, reason) VALUES ($1, $2, $3, $4)',
    [orderId, from, to, reason],
  );
  return true;
}
