-- Ingather admin dashboard: invite links for new team members.
-- Safe to run more than once. It only adds columns to the admin_users table (created on 12 Nov);
-- no organiser table is touched.
-- Run it in Supabase: SQL Editor -> New query -> paste -> Run.

-- A new team member gets an email link to set their own password. Only a hash of the link is kept.
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS invite_token_hash VARCHAR(128);
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS invite_expires_at TIMESTAMPTZ;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS invited_at TIMESTAMPTZ;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS joined_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_invite_token ON admin_users (invite_token_hash) WHERE invite_token_hash IS NOT NULL;
