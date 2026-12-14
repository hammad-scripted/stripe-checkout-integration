import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db.js';
import { inTransaction } from '../db.js';
import type { PaymentGateway } from '../payments.js';

const CheckoutRequest = z.object({
  email: z.email(),
  items: z
    .array(z.object({ productId: z.string().min(1), quantity: z.number().int().min(1).max(20) }))
    .min(1)
    .max(20),
});

interface ProductRow {
  id: string;
  name: string;
  description: string;
  price_cents: number;
  currency: string;
}

export function checkoutRouter(db: Db, gateway: PaymentGateway, publicUrl: string): Router {
  const router = Router();

  router.get('/products', async (_req, res) => {
    const { rows } = await db.query(
      'SELECT id, name, description, price_cents, currency, image_url FROM product WHERE active ORDER BY price_cents',
    );
    res.json(rows);
  });

  /**
   * Creates a pending order and a Stripe Checkout Session for it.
   * Prices always come from our database: the browser only sends product ids and quantities.
   */
  router.post('/checkout', async (req, res) => {
    const parsed = CheckoutRequest.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request', issues: z.flattenError(parsed.error).fieldErrors });
      return;
    }
    // Merge duplicate lines for the same product.
    const quantities = new Map<string, number>();
    for (const item of parsed.data.items) {
      quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.quantity);
    }

    const { rows: products } = await db.query<ProductRow>(
      'SELECT id, name, description, price_cents, currency FROM product WHERE active AND id = ANY($1)',
      [[...quantities.keys()]],
    );
    const missing = [...quantities.keys()].filter((id) => !products.some((p) => p.id === id));
    if (missing.length > 0) {
      res.status(400).json({ error: `Unknown or unavailable product: ${missing.join(', ')}` });
      return;
    }
    const currencies = new Set(products.map((p) => p.currency));
    if (currencies.size > 1) {
      res.status(400).json({ error: 'All items in one order must use the same currency' });
      return;
    }
    const currency = products[0]!.currency;
    const total = products.reduce((sum, p) => sum + p.price_cents * quantities.get(p.id)!, 0);

    const orderId = await inTransaction(db, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        'INSERT INTO orders (email, total_cents, currency) VALUES ($1, $2, $3) RETURNING id',
        [parsed.data.email, total, currency],
      );
      const id = rows[0]!.id;
      for (const p of products) {
        await tx.query(
          'INSERT INTO order_item (order_id, product_id, quantity, unit_price_cents) VALUES ($1, $2, $3, $4)',
          [id, p.id, quantities.get(p.id), p.price_cents],
        );
      }
      await tx.query(
        "INSERT INTO order_event (order_id, from_status, to_status, reason) VALUES ($1, NULL, 'pending', 'checkout started')",
        [id],
      );
      return id;
    });

    const session = await gateway.createCheckoutSession({
      orderId,
      email: parsed.data.email,
      lines: products.map((p) => ({
        name: p.name,
        description: p.description,
        unitAmount: p.price_cents,
        currency: p.currency,
        quantity: quantities.get(p.id)!,
      })),
      successUrl: `${publicUrl}/order.html?id=${orderId}`,
      cancelUrl: `${publicUrl}/?cancelled=${orderId}`,
    });
    await db.query('UPDATE orders SET stripe_session_id = $2, updated_at = now() WHERE id = $1', [orderId, session.id]);

    res.status(201).json({ orderId, checkoutUrl: session.url, totalCents: total, currency });
  });

  router.get('/orders/:id', async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const { rows } = await db.query(
      `SELECT o.id, o.status, o.total_cents, o.currency, o.paid_at, o.created_at,
              json_agg(json_build_object('productId', i.product_id, 'name', p.name,
                       'quantity', i.quantity, 'unitPriceCents', i.unit_price_cents)) AS items,
              (SELECT json_agg(json_build_object('to', e.to_status, 'reason', e.reason, 'at', e.created_at) ORDER BY e.id)
                 FROM order_event e WHERE e.order_id = o.id) AS history
         FROM orders o
         JOIN order_item i ON i.order_id = o.id
         JOIN product p ON p.id = i.product_id
        WHERE o.id = $1
        GROUP BY o.id`,
      [req.params.id],
    );
    if (rows.length === 0) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    res.json(rows[0]);
  });

  return router;
}
