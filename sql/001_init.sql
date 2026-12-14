CREATE TABLE IF NOT EXISTS product (
    id           TEXT PRIMARY KEY,               -- e.g. 'mug-classic'
    name         TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    price_cents  INTEGER NOT NULL CHECK (price_cents > 0),
    currency     TEXT NOT NULL DEFAULT 'inr',
    image_url    TEXT,
    active       BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS orders (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email              TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'paid', 'failed', 'expired', 'refunded')),
    total_cents        INTEGER NOT NULL CHECK (total_cents > 0),
    currency           TEXT NOT NULL,
    stripe_session_id  TEXT UNIQUE,
    payment_intent_id  TEXT UNIQUE,
    paid_at            TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_item (
    order_id          UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    product_id        TEXT NOT NULL REFERENCES product (id),
    quantity          INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 20),
    unit_price_cents  INTEGER NOT NULL,          -- price snapshot at checkout time
    PRIMARY KEY (order_id, product_id)
);

-- Every Stripe event we have handled. The primary key makes webhook handling idempotent:
-- Stripe retries and duplicate deliveries are recognised and skipped.
CREATE TABLE IF NOT EXISTS stripe_event (
    id           TEXT PRIMARY KEY,
    type         TEXT NOT NULL,
    order_id     UUID REFERENCES orders (id),
    received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Audit trail of order status changes, handy for support and reconciliation.
CREATE TABLE IF NOT EXISTS order_event (
    id          BIGSERIAL PRIMARY KEY,
    order_id    UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    from_status TEXT,
    to_status   TEXT NOT NULL,
    reason      TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_event_order ON order_event (order_id, id);

INSERT INTO product (id, name, description, price_cents, currency, image_url) VALUES
    ('coffee-beans-250g', 'Single-origin coffee beans', 'Chikmagalur arabica, 250 g, medium roast', 49900, 'inr', '/img/beans.svg'),
    ('pour-over-kit',     'Pour-over brewing kit',      'Ceramic dripper, 40 paper filters, scoop',  129900, 'inr', '/img/kit.svg'),
    ('cold-brew-bottle',  'Cold brew bottle',           '1 litre glass bottle with steel filter',     89900, 'inr', '/img/bottle.svg')
ON CONFLICT (id) DO NOTHING;
