-- Ingather security update, 16 Nov 2026: unusual RSVP activity alerts.
-- Additive only: it adds one optional column and one new table, and changes no existing data.
-- Run this in Supabase BEFORE the new backend goes live (the new code reads these).
-- Safe to run more than once.

-- 1. A notification can now be for one organisation only (church_id set),
--    or for everyone as before (church_id empty: every existing broadcast stays that way).
ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS church_id INTEGER REFERENCES churches(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS notifications_church_id_idx
  ON notifications (church_id, created_at DESC);

-- 2. A record of each "unusual RSVP activity" alert, shown on the admin dashboard Overview.
CREATE TABLE IF NOT EXISTS rsvp_volume_alerts (
  id SERIAL PRIMARY KEY,
  pre_event_id INTEGER NOT NULL REFERENCES pre_events(id) ON DELETE CASCADE,
  church_id INTEGER REFERENCES churches(id) ON DELETE CASCADE,
  rsvp_count INTEGER NOT NULL,
  window_minutes INTEGER NOT NULL DEFAULT 60,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS rsvp_volume_alerts_event_idx
  ON rsvp_volume_alerts (pre_event_id, created_at DESC);
CREATE INDEX IF NOT EXISTS rsvp_volume_alerts_created_idx
  ON rsvp_volume_alerts (created_at DESC);

-- Only Ingather's server reads this table; block Supabase's public API from it.
ALTER TABLE rsvp_volume_alerts ENABLE ROW LEVEL SECURITY;

-- 3. Makes "how many public RSVPs did this event get in the last hour" fast.
CREATE INDEX IF NOT EXISTS pre_event_rsvps_event_created_idx
  ON pre_event_rsvps (pre_event_id, created_at DESC);
