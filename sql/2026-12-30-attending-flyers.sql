-- Ingather update, 30 Dec 2026: "I'll be attending" flyers on RSVP pages (paid plans).
-- Additive only: one new table, nothing existing is changed or removed.
-- Run this in Supabase BEFORE the new backend goes live. Safe to run more than once.
-- Guests' photos are never stored: each flyer is made on the guest's own phone.
CREATE TABLE IF NOT EXISTS pre_event_flyers (
  pre_event_id INTEGER PRIMARY KEY REFERENCES pre_events(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  public_link BOOLEAN NOT NULL DEFAULT FALSE,          -- anyone with /rsvp/<page>/flyer can make one
  design_url TEXT NOT NULL,
  design_storage_path TEXT,
  design_name VARCHAR(255),
  design_width INTEGER NOT NULL CHECK (design_width BETWEEN 200 AND 4000),
  design_height INTEGER NOT NULL CHECK (design_height BETWEEN 200 AND 4000),
  config JSONB NOT NULL DEFAULT '{}'::jsonb,           -- where the photo and name go, and the name style
  made_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Only the Ingather server (service role) reads and writes this table.
ALTER TABLE pre_event_flyers ENABLE ROW LEVEL SECURITY;
