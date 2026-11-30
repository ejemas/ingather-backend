-- Ingather update, 30 Nov 2026: Cities (one HQ account with city accounts under it).
-- Additive only: new optional columns and two new tables. No existing data is changed.
-- Run this in Supabase BEFORE the new backend goes live. Safe to run more than once.

-- 1. A city is a normal Ingather account linked to its HQ account.
--    parent_church_id: the HQ this account belongs to (empty for every account today).
--    city_name: the city's own name, e.g. "Warri". The account's public name becomes "HQ name · Warri".
--    city_origin: 'created' (HQ created it, its data stays with HQ) or 'joined' (an existing account
--    that accepted an invite; it keeps its own data if it leaves).
--    original_church_name / original_branch_name: a joined account's own names, restored if it leaves.
ALTER TABLE churches ADD COLUMN IF NOT EXISTS parent_church_id INTEGER REFERENCES churches(id) ON DELETE SET NULL;
ALTER TABLE churches ADD COLUMN IF NOT EXISTS city_name VARCHAR(120);
ALTER TABLE churches ADD COLUMN IF NOT EXISTS city_origin VARCHAR(20);
ALTER TABLE churches ADD COLUMN IF NOT EXISTS city_joined_at TIMESTAMPTZ;
ALTER TABLE churches ADD COLUMN IF NOT EXISTS original_church_name VARCHAR(255);
ALTER TABLE churches ADD COLUMN IF NOT EXISTS original_branch_name VARCHAR(255);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'churches_parent_not_self') THEN
    ALTER TABLE churches ADD CONSTRAINT churches_parent_not_self CHECK (parent_church_id IS NULL OR parent_church_id <> id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS churches_parent_church_id_idx
  ON churches (parent_church_id)
  WHERE parent_church_id IS NOT NULL;

-- 2. Invites from an HQ: to a new city lead (kind 'lead'), or to an existing account (kind 'join').
CREATE TABLE IF NOT EXISTS city_invites (
  id SERIAL PRIMARY KEY,
  hq_church_id INTEGER NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
  city_church_id INTEGER REFERENCES churches(id) ON DELETE CASCADE,
  kind VARCHAR(10) NOT NULL CHECK (kind IN ('lead', 'join')),
  email VARCHAR(255) NOT NULL,
  city_name VARCHAR(120) NOT NULL,
  token_hash VARCHAR(64),
  status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  responded_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS city_invites_token_hash_idx ON city_invites (token_hash) WHERE token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS city_invites_hq_idx ON city_invites (hq_church_id, status);
CREATE INDEX IF NOT EXISTS city_invites_city_idx ON city_invites (city_church_id, status);
CREATE INDEX IF NOT EXISTS city_invites_email_idx ON city_invites (LOWER(email), status);

-- 3. What HQ changed while managing a city, shown to HQ on the Cities page.
CREATE TABLE IF NOT EXISTS city_activity (
  id SERIAL PRIMARY KEY,
  hq_church_id INTEGER NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
  city_church_id INTEGER NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
  action VARCHAR(160) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS city_activity_city_idx ON city_activity (city_church_id, created_at DESC);

-- Only Ingather's server reads these tables; block Supabase's public API from them.
ALTER TABLE city_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE city_activity ENABLE ROW LEVEL SECURITY;
