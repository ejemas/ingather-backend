-- Ingather update, 23 Dec 2026: plans and payments (Nomba).
-- Additive only: three new tables, nothing existing is changed or removed.
-- Run this in Supabase BEFORE the new backend goes live. Safe to run more than once.

-- 1. Every plan payment an organiser starts. Amounts are in Naira and are always worked out by the
--    server, never taken from the browser. A payment only becomes 'paid' after Ingather has asked
--    Nomba directly and Nomba confirmed it.
CREATE TABLE IF NOT EXISTS billing_payments (
  id SERIAL PRIMARY KEY,
  church_id INTEGER NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
  plan VARCHAR(20) NOT NULL CHECK (plan IN ('single', 'large', 'recurring', 'hq_event', 'hq_monthly')),
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
  reference VARCHAR(50) NOT NULL UNIQUE,              -- Ingather's own reference, sent to Nomba
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed')),
  pre_event_id INTEGER REFERENCES pre_events(id) ON DELETE SET NULL,  -- single / large
  items JSONB NOT NULL DEFAULT '[]'::jsonb,           -- hq_event: [{"cityId":2,"preEventId":11,"size":"standard"}]
  checkout_link TEXT,
  nomba_order_reference VARCHAR(100),
  nomba_transaction_id VARCHAR(150),
  paid_amount NUMERIC(12, 2),
  period_start TIMESTAMPTZ,                           -- recurring / hq_monthly, once paid
  period_end TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS billing_payments_church_idx ON billing_payments (church_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS billing_payments_nomba_tx_idx
  ON billing_payments (nomba_transaction_id) WHERE nomba_transaction_id IS NOT NULL;

-- 2. A paid (or given) guest limit for one RSVP page. It lasts for the life of that page.
CREATE TABLE IF NOT EXISTS billing_event_plans (
  id SERIAL PRIMARY KEY,
  pre_event_id INTEGER NOT NULL UNIQUE REFERENCES pre_events(id) ON DELETE CASCADE,
  church_id INTEGER NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
  plan VARCHAR(20) NOT NULL CHECK (plan IN ('single', 'large', 'hq_event')),
  guest_limit INTEGER NOT NULL CHECK (guest_limit > 0),
  source VARCHAR(20) NOT NULL DEFAULT 'payment' CHECK (source IN ('payment', 'admin')),
  payment_id INTEGER REFERENCES billing_payments(id) ON DELETE SET NULL,
  note VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Monthly plans (Recurring, HQ Monthly). Each paid month is one row; a renewal starts when the
--    current month ends, so paying early never loses days.
CREATE TABLE IF NOT EXISTS billing_account_plans (
  id SERIAL PRIMARY KEY,
  church_id INTEGER NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
  plan VARCHAR(20) NOT NULL CHECK (plan IN ('recurring', 'hq_monthly')),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  source VARCHAR(20) NOT NULL DEFAULT 'payment' CHECK (source IN ('payment', 'admin')),
  payment_id INTEGER REFERENCES billing_payments(id) ON DELETE SET NULL,
  note VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS billing_account_plans_church_idx ON billing_account_plans (church_id, ends_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS billing_account_plans_payment_idx
  ON billing_account_plans (payment_id) WHERE payment_id IS NOT NULL;

-- Only the Ingather server (service role) reads and writes these tables.
ALTER TABLE billing_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_event_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_account_plans ENABLE ROW LEVEL SECURITY;
