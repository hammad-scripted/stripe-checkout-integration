# Stripe Checkout integration

A small online store wired to **Stripe Checkout** the way a real business needs it: prices are
calculated on the server, orders are confirmed only by **signed webhooks**, and duplicate or
out-of-order events from Stripe can never double-fulfil or "un-pay" an order.

**Stack:** Node.js 22 · TypeScript · Express 5 · Stripe API (`stripe` v23) · PostgreSQL ·
Zod · Pino · Vitest + Supertest · Docker · GitHub Actions

| Storefront | Order confirmed by webhook |
|---|---|
| ![Storefront](docs/screenshots/storefront.png) | ![Order page](docs/screenshots/order-paid.png) |

## What it does

1. The shopper adds items to the cart and clicks **Pay with Stripe**.
2. `POST /api/checkout` looks up real prices in PostgreSQL (the browser only sends product ids and
   quantities), stores a `pending` order with a price snapshot, and creates a Stripe Checkout Session
   with an **idempotency key**, so a retried request never creates a second session.
3. The shopper pays on Stripe's hosted page and is sent back to `/order.html`.
4. Stripe calls `POST /webhooks/stripe`. The app **verifies the signature** on the raw body, records the
   event id, and moves the order to `paid` in the same database transaction.

## The details clients usually get wrong (and this handles)

| Problem | How it's handled |
|---|---|
| Someone fakes a "payment succeeded" request | Every webhook is verified with `stripe.webhooks.constructEvent` and the signing secret. Bad signatures get `400`. |
| Stripe retries a webhook, or sends it twice | Event ids are stored with a primary key (`stripe_event`). A repeat is acknowledged and skipped. Tested with 5 concurrent duplicate deliveries. |
| Events arrive out of order (e.g. `expired` after `paid`) | An explicit order state machine (`src/orders.ts`) ignores transitions that aren't allowed. |
| Bank debits and other delayed payment methods | `checkout.session.completed` with `payment_status: unpaid` keeps the order pending until `async_payment_succeeded` / `failed`. |
| The browser edits the price | Prices only ever come from the database, and the webhook re-checks that Stripe's `amount_total` and currency match the order. |
| Crash halfway through handling an event | The event record and the order update commit together, or not at all. |
| Refunds | `charge.refunded` (full refund) moves the order to `refunded`, matched through the saved PaymentIntent id. |
| Support asks "what happened to order X?" | Every status change is written to `order_event` and shown as a timeline on the order page. |

## Run it

**Option A: fully offline with Docker** (uses [stripe-mock](https://github.com/stripe/stripe-mock), no Stripe account needed):

```bash
docker compose up --build
open http://localhost:3000
```

**Option B: with your Stripe test account** (Node 22, PostgreSQL, and the [Stripe CLI](https://docs.stripe.com/stripe-cli)):

```bash
cp .env.example .env            # add your sk_test_... key
npm install
stripe listen --forward-to localhost:3000/webhooks/stripe   # prints whsec_..., put it in .env
npm run dev                     # http://localhost:3000, pay with card 4242 4242 4242 4242
```

Then try `stripe trigger checkout.session.completed`, or refund a payment in the Stripe Dashboard and
watch the order page update.

Without the Stripe CLI you can send a correctly signed test webhook yourself:

```bash
npx tsx scripts/simulate-webhook.ts <orderId>                           # marks it paid
npx tsx scripts/simulate-webhook.ts <orderId> checkout.session.expired  # ignored once paid
```

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/products` | Active products |
| POST | `/api/checkout` | `{ email, items: [{ productId, quantity }] }` → `{ orderId, checkoutUrl, totalCents }` |
| GET | `/api/orders/:id` | Status, items and status history |
| POST | `/webhooks/stripe` | Stripe events (signature required) |
| GET | `/health` | Liveness + database check |

Handled events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`.
Anything else is acknowledged with `200` so Stripe doesn't keep retrying.

## Tests

```bash
npm test     # needs PostgreSQL; set TEST_DATABASE_URL (default postgres://app:app@localhost:5432/payments_test)
```

17 tests run against a real PostgreSQL database and use the real Stripe SDK to sign and verify
webhook payloads. Only the outgoing "create Checkout Session" call is faked, so the suite runs offline.
CI runs typecheck, tests and build on every push.

![Tests](docs/screenshots/tests.png)

## Project layout

```
src/
├── app.ts               Express app (webhooks mounted before the JSON parser to keep the raw body)
├── server.ts            startup, migrations, graceful shutdown
├── config.ts            environment validation with Zod
├── payments.ts          PaymentGateway interface + Stripe implementation
├── orders.ts            order state machine and status transitions
└── routes/
    ├── checkout.ts      products, checkout, order status
    └── webhooks.ts      signature check, idempotency, event handling
sql/001_init.sql         schema + demo products
public/                  storefront and order pages (plain HTML/JS)
scripts/simulate-webhook.ts
```

## Adapting it for a client

- **Another provider** (Razorpay, PayPal): implement `PaymentGateway` and a matching webhook route;
  the order, idempotency and state-machine code stays the same.
- **Fulfilment**: send the confirmation email or call the warehouse API where the order moves to `paid`
  in `routes/webhooks.ts`; it already runs exactly once per order.
- **Subscriptions**: switch the session to `mode: 'subscription'` and handle `invoice.paid` /
  `customer.subscription.deleted` the same way.
