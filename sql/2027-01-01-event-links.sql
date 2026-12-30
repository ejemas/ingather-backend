-- Ingather update, 1 Jan 2027: personalized links for RSVP and ticket pages (ingather.app/your-event).
-- Additive only: one new table, nothing existing is changed or removed. Old /rsvp/... links keep working.
-- Run this in Supabase BEFORE the new backend goes live. Safe to run more than once.
CREATE TABLE IF NOT EXISTS event_links (
  name VARCHAR(40) PRIMARY KEY CHECK (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(name) >= 3),
  church_id INTEGER NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
  -- Empty after the event page is deleted: the name stays with the same account, so an old flyer
  -- can never open somebody else's event.
  pre_event_id INTEGER REFERENCES pre_events(id) ON DELETE SET NULL,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,            -- FALSE: an earlier name that still opens the page
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One current name per page.
CREATE UNIQUE INDEX IF NOT EXISTS idx_event_links_current ON event_links (pre_event_id) WHERE is_current;
CREATE INDEX IF NOT EXISTS idx_event_links_pre_event ON event_links (pre_event_id);

-- Only the Ingather server (service role) reads and writes this table.
ALTER TABLE event_links ENABLE ROW LEVEL SECURITY;
