-- Ingather update, 31 Dec 2026: ticket sales.
-- Additive only: new tables, and three empty columns on the guest list. Nothing existing is changed
-- or removed. Run this in Supabase BEFORE the new backend goes live. Safe to run more than once.
-- All amounts are whole Naira and are always worked out by the server, never by the browser.

-- 1. Whether an event page sells tickets, and who pays the ticket fee.
CREATE TABLE IF NOT EXISTS ticket_settings (
  pre_event_id INTEGER PRIMARY KEY REFERENCES pre_events(id) ON DELETE CASCADE,
  selling BOOLEAN NOT NULL DEFAULT FALSE,
  fee_payer VARCHAR(10) NOT NULL DEFAULT 'guest' CHECK (fee_payer IN ('guest', 'organiser')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Where each organiser is paid.
CREATE TABLE IF NOT EXISTS ticket_bank_accounts (
  church_id INTEGER PRIMARY KEY REFERENCES churches(id) ON DELETE CASCADE,
  bank_name VARCHAR(120) NOT NULL,
  bank_code VARCHAR(20),
  account_number VARCHAR(10) NOT NULL CHECK (account_number ~ '^[0-9]{10}$'),
  account_name VARCHAR(160) NOT NULL,
  confirmed BOOLEAN NOT NULL DEFAULT FALSE,           -- TRUE when the bank itself gave the name
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The number Ingather calls before a change of account. Set with the first account, and never changed by
-- a change request, so someone who gets into an account can't point the call at themselves.
ALTER TABLE ticket_bank_accounts ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(20);

-- 3. Orders. An order only becomes 'paid' after Ingather has asked Nomba directly.
--    refund_due: the money arrived after the tickets had sold out, so all of it goes back.
CREATE TABLE IF NOT EXISTS ticket_orders (
  id SERIAL PRIMARY KEY,
  reference VARCHAR(50) NOT NULL UNIQUE,
  church_id INTEGER NOT NULL REFERENCES churches(id),
  pre_event_id INTEGER REFERENCES pre_events(id) ON DELETE SET NULL,
  event_title VARCHAR(255) NOT NULL,
  event_starts_at TIMESTAMPTZ,                        -- the event time when this order was made
  buyer_name VARCHAR(255) NOT NULL,
  buyer_email VARCHAR(255) NOT NULL,
  buyer_details JSONB NOT NULL DEFAULT '{}'::jsonb,   -- the buyer's answers to the event's form
  fee_payer VARCHAR(10) NOT NULL CHECK (fee_payer IN ('guest', 'organiser')),
  subtotal INTEGER NOT NULL CHECK (subtotal >= 0),    -- ticket prices added up
  guest_fee INTEGER NOT NULL DEFAULT 0 CHECK (guest_fee >= 0),
  total INTEGER NOT NULL CHECK (total >= 0),          -- what the buyer pays
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'refund_due', 'expired')),
  hold_until TIMESTAMPTZ NOT NULL,
  checkout_link TEXT,
  nomba_order_reference VARCHAR(100),
  nomba_transaction_id VARCHAR(150),
  paid_amount NUMERIC(12, 2),
  last_attempt_failed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  email_attempts INTEGER NOT NULL DEFAULT 0,
  email_tried_at TIMESTAMPTZ,
  emailed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ticket_orders_event_idx ON ticket_orders (pre_event_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS ticket_orders_church_idx ON ticket_orders (church_id, status, paid_at DESC);
CREATE INDEX IF NOT EXISTS ticket_orders_pending_idx ON ticket_orders (created_at DESC) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS ticket_orders_nomba_tx_idx
  ON ticket_orders (nomba_transaction_id) WHERE nomba_transaction_id IS NOT NULL;

-- 4. One row per ticket, with the price and fee at the moment it was bought.
CREATE TABLE IF NOT EXISTS ticket_items (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES ticket_orders(id),
  position INTEGER NOT NULL,
  tier_id VARCHAR(8) NOT NULL,
  tier_name VARCHAR(60) NOT NULL,
  guest_name VARCHAR(255) NOT NULL,
  price INTEGER NOT NULL CHECK (price >= 0),
  fee INTEGER NOT NULL DEFAULT 0 CHECK (fee >= 0),
  organiser_share INTEGER NOT NULL,                   -- what the organiser receives for it
  rsvp_id INTEGER REFERENCES pre_event_rsvps(id) ON DELETE SET NULL,
  refunded_at TIMESTAMPTZ,
  UNIQUE (order_id, position)
);
CREATE INDEX IF NOT EXISTS ticket_items_tier_idx ON ticket_items (tier_id);
CREATE INDEX IF NOT EXISTS ticket_items_rsvp_idx ON ticket_items (rsvp_id) WHERE rsvp_id IS NOT NULL;

-- 5. Refunds, sent by the Ingather team from Nomba.
CREATE TABLE IF NOT EXISTS ticket_refunds (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES ticket_orders(id),
  reason VARCHAR(20) NOT NULL CHECK (reason IN ('organiser', 'sold_out')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  ticket_count INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(10) NOT NULL DEFAULT 'to_send' CHECK (status IN ('to_send', 'sent')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  sent_by VARCHAR(120),
  sent_reference VARCHAR(120)
);
CREATE INDEX IF NOT EXISTS ticket_refunds_status_idx ON ticket_refunds (status, created_at);
CREATE INDEX IF NOT EXISTS ticket_refunds_order_idx ON ticket_refunds (order_id);

-- 6. Money paid out to organisers, and which event each part of it was for.
CREATE TABLE IF NOT EXISTS ticket_payouts (
  id SERIAL PRIMARY KEY,
  church_id INTEGER NOT NULL REFERENCES churches(id),
  sales_before TIMESTAMPTZ NOT NULL,                  -- covers sales up to this moment (Sunday midnight)
  amount INTEGER NOT NULL CHECK (amount > 0),         -- before the bank transfer charge
  transfer_charge INTEGER NOT NULL DEFAULT 0 CHECK (transfer_charge >= 0),
  bank_name VARCHAR(120) NOT NULL,
  account_number VARCHAR(10) NOT NULL,
  account_name VARCHAR(160) NOT NULL,
  reference VARCHAR(120),
  sent_by VARCHAR(120),
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  undone_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ticket_payouts_church_idx ON ticket_payouts (church_id, sent_at DESC);
CREATE TABLE IF NOT EXISTS ticket_payout_lines (
  id SERIAL PRIMARY KEY,
  payout_id INTEGER NOT NULL REFERENCES ticket_payouts(id),
  pre_event_id INTEGER REFERENCES pre_events(id) ON DELETE SET NULL,
  event_title VARCHAR(255) NOT NULL,
  amount INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ticket_payout_lines_event_idx ON ticket_payout_lines (pre_event_id);
CREATE INDEX IF NOT EXISTS ticket_payout_lines_payout_idx ON ticket_payout_lines (payout_id);

-- 7. Guests who came from a ticket. One buyer can hold several tickets, so ticket_email is where the
--    pass is sent and ticket_price is what that ticket cost. All three stay empty for RSVPs.
ALTER TABLE pre_event_rsvps ADD COLUMN IF NOT EXISTS ticket_item_id INTEGER;
ALTER TABLE pre_event_rsvps ADD COLUMN IF NOT EXISTS ticket_email VARCHAR(255);
ALTER TABLE pre_event_rsvps ADD COLUMN IF NOT EXISTS ticket_price INTEGER;

-- 8. Changing a bank account. The first account is saved straight away; every later change waits here
--    until the Ingather team has called the organiser and approved it. The old account stays in use.
CREATE TABLE IF NOT EXISTS ticket_bank_changes (
  id SERIAL PRIMARY KEY,
  church_id INTEGER NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
  bank_name VARCHAR(120) NOT NULL,
  bank_code VARCHAR(20),
  account_number VARCHAR(10) NOT NULL CHECK (account_number ~ '^[0-9]{10}$'),
  account_name VARCHAR(160) NOT NULL,
  confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(10) NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'declined', 'cancelled')),
  ready_at TIMESTAMPTZ NOT NULL,                      -- 3 working days after it was asked for
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ,
  decided_by VARCHAR(120)
);
CREATE UNIQUE INDEX IF NOT EXISTS ticket_bank_changes_waiting_idx ON ticket_bank_changes (church_id) WHERE status = 'waiting';

-- Only the Ingather server reads and writes these tables.
ALTER TABLE ticket_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_bank_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_payout_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_bank_changes ENABLE ROW LEVEL SECURITY;
