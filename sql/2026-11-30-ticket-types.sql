-- Ingather update, 30 Nov 2026: ticket types on RSVP pages (Regular, VIP, Front Row ... in the
-- organiser's own words). Additive only: two new optional columns, no existing data is changed.
-- Run this in Supabase BEFORE the new backend goes live. Safe to run more than once.

-- 1. The ticket types an organiser has set up for an RSVP page, in display order:
--    [{"id": "a1b2c3d4", "name": "VIP", "color": "gold", "note": "Front rows, use gate B"}]
ALTER TABLE pre_events
  ADD COLUMN IF NOT EXISTS ticket_tiers JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 2. The ticket type a guest holds. Only the organiser sets this (import, manual add or edit),
--    so guests cannot give themselves a better ticket. It is separate from the older optional
--    "Ticket Type" question on the public RSVP form (ticket_type), which stays as it is.
ALTER TABLE pre_event_rsvps
  ADD COLUMN IF NOT EXISTS ticket_tier VARCHAR(60);

CREATE INDEX IF NOT EXISTS pre_event_rsvps_ticket_tier_idx
  ON pre_event_rsvps (pre_event_id, LOWER(ticket_tier))
  WHERE ticket_tier IS NOT NULL;
