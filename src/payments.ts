import Stripe from 'stripe';

export interface CheckoutLine {
  name: string;
  description: string;
  unitAmount: number;
  currency: string;
  quantity: number;
}

export interface CreateSessionInput {
  orderId: string;
  email: string;
  lines: CheckoutLine[];
  successUrl: string;
  cancelUrl: string;
}

/**
 * The small slice of Stripe this app uses. Routes depend on this interface,
 * so tests can swap in a fake without network calls.
 */
export interface PaymentGateway {
  createCheckoutSession(input: CreateSessionInput): Promise<{ id: string; url: string }>;
  verifyWebhook(rawBody: Buffer, signature: string): Stripe.Event;
}

export class StripeGateway implements PaymentGateway {
  private readonly stripe: Stripe;

  constructor(secretKey: string, private readonly webhookSecret: string, stripe?: Stripe, apiBase?: string) {
    const base = apiBase ? new URL(apiBase) : undefined;
    this.stripe =
      stripe ??
      new Stripe(secretKey, {
        maxNetworkRetries: 2,
        timeout: 10_000,
        ...(base && {
          host: base.hostname,
          port: Number(base.port || (base.protocol === 'https:' ? 443 : 80)),
          protocol: base.protocol.replace(':', '') as 'http' | 'https',
        }),
      });
  }

  async createCheckoutSession(input: CreateSessionInput) {
    const session = await this.stripe.checkout.sessions.create(
      {
        mode: 'payment',
        customer_email: input.email,
        client_reference_id: input.orderId,
        metadata: { orderId: input.orderId },
        payment_intent_data: { metadata: { orderId: input.orderId } },
        line_items: input.lines.map((l) => ({
          quantity: l.quantity,
          price_data: {
            currency: l.currency,
            unit_amount: l.unitAmount,
            product_data: { name: l.name, description: l.description || undefined },
          },
        })),
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        expires_at: Math.floor(Date.now() / 1000) + 30 * 60, // hold the cart for 30 minutes
      },
      // Same order -> same session, even if the request is retried after a timeout.
      { idempotencyKey: `checkout-${input.orderId}` },
    );
    if (!session.url) throw new Error('Stripe did not return a Checkout URL');
    return { id: session.id, url: session.url };
  }

  verifyWebhook(rawBody: Buffer, signature: string): Stripe.Event {
    return this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
  }
}
