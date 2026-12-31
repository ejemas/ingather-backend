-- Ingather update, 2 Jan 2027: admin payments, payout reminders, suspending organisers, blocked link
-- names and broadcasts to a chosen group.
-- Additive only: new columns that start empty and new tables. Nothing existing is changed or removed.
-- Run this in Supabase BEFORE the new backend goes live. Safe to run more than once.

-- Suspended organisers. Empty = not suspended.
ALTER TABLE churches ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;
ALTER TABLE churches ADD COLUMN IF NOT EXISTS suspended_reason VARCHAR(60);
ALTER TABLE churches ADD COLUMN IF NOT EXISTS suspended_note VARCHAR(500);
ALTER TABLE churches ADD COLUMN IF NOT EXISTS suspended_by VARCHAR(120);
CREATE INDEX IF NOT EXISTS churches_suspended_idx ON churches (id) WHERE suspended_at IS NOT NULL;

-- Personalized link names nobody can use.
CREATE TABLE IF NOT EXISTS event_link_blocks (
  name VARCHAR(40) PRIMARY KEY,
  blocked_by VARCHAR(120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A broadcast to a chosen group. Each organiser in the group gets their own notification.
CREATE TABLE IF NOT EXISTS broadcast_groups (
  id SERIAL PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  message TEXT NOT NULL,
  audience VARCHAR(20) NOT NULL,
  reach INTEGER NOT NULL DEFAULT 0,
  sent_by VARCHAR(120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS broadcast_group_id INTEGER REFERENCES broadcast_groups(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS notifications_broadcast_group_idx ON notifications (broadcast_group_id) WHERE broadcast_group_id IS NOT NULL;

-- Which automatic reminders are on (no row = on).
CREATE TABLE IF NOT EXISTS payout_reminder_settings (
  kind VARCHAR(20) PRIMARY KEY CHECK (kind IN ('coming', 'no_bank', 'event_close', 'owner')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by VARCHAR(120)
);

-- One row for each reminder email, so nobody gets the same one twice.
CREATE TABLE IF NOT EXISTS payout_reminders (
  dedupe VARCHAR(120) PRIMARY KEY,
  kind VARCHAR(20) NOT NULL,
  church_id INTEGER REFERENCES churches(id) ON DELETE CASCADE,
  status VARCHAR(10) NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS payout_reminders_church_idx ON payout_reminders (church_id, created_at DESC);

-- Only the Ingather server (service role) reads and writes these tables.
ALTER TABLE event_link_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE broadcast_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE payout_reminder_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE payout_reminders ENABLE ROW LEVEL SECURITY;
