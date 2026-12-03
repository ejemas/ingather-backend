-- Ingather update, 3 Dec 2026: City picker (one HQ RSVP link that sends each guest to their city's RSVP page).
-- Additive only: two new tables. No existing table or data is changed.
-- Run this in Supabase BEFORE the new backend goes live. Safe to run more than once.
-- Until it is run, every RSVP page keeps working exactly as before and the City picker card stays hidden.

-- 1. Whether an HQ RSVP page shows "Choose your city" instead of its own form.
CREATE TABLE IF NOT EXISTS pre_event_city_pickers (
  pre_event_id INTEGER PRIMARY KEY REFERENCES pre_events(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Which RSVP page each city sends guests to. One row per city per HQ page.
--    Removed automatically when the HQ page, the city account or the city's page is deleted.
CREATE TABLE IF NOT EXISTS pre_event_city_routes (
  id SERIAL PRIMARY KEY,
  pre_event_id INTEGER NOT NULL REFERENCES pre_events(id) ON DELETE CASCADE,
  city_church_id INTEGER NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
  target_pre_event_id INTEGER NOT NULL REFERENCES pre_events(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (pre_event_id, city_church_id)
);

CREATE INDEX IF NOT EXISTS pre_event_city_routes_target_idx ON pre_event_city_routes (target_pre_event_id);
CREATE INDEX IF NOT EXISTS pre_event_city_routes_city_idx ON pre_event_city_routes (city_church_id);

-- Only Ingather's server reads these tables; block Supabase's public API from them.
ALTER TABLE pre_event_city_pickers ENABLE ROW LEVEL SECURITY;
ALTER TABLE pre_event_city_routes ENABLE ROW LEVEL SECURITY;
