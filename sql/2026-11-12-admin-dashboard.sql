-- Ingather admin dashboard: the Ingather team's own sign-in, kept apart from organiser accounts.
-- Safe to run more than once. It only creates new things; no existing table is changed.
-- Run it in Supabase: SQL Editor -> New query -> paste -> Run.

-- People on the Ingather team who can open the admin dashboard.
CREATE TABLE IF NOT EXISTS admin_users (
    id SERIAL PRIMARY KEY,
    email VARCHAR(255) NOT NULL UNIQUE,
    full_name VARCHAR(120) NOT NULL,

    -- owner = everything, admin = day-to-day work, viewer = look only
    role VARCHAR(12) NOT NULL DEFAULT 'viewer'
        CHECK (role IN ('owner', 'admin', 'viewer')),

    password_hash VARCHAR(255) NOT NULL,

    -- Authenticator app secret, encrypted. totp_enabled_at stays empty until the
    -- person has scanned the code and typed a correct code once.
    totp_secret_enc TEXT,
    totp_enabled_at TIMESTAMPTZ,

    -- Backup sign-in by email: a 6-digit code, stored hashed, valid 10 minutes.
    email_code_hash VARCHAR(128),
    email_code_expires_at TIMESTAMPTZ,

    -- Wrong tries. After 5 the account is paused for 15 minutes.
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TIMESTAMPTZ,

    last_sign_in_at TIMESTAMPTZ,
    disabled_at TIMESTAMPTZ,
    created_by INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8 single-use backup codes per person, stored hashed and shown only once.
CREATE TABLE IF NOT EXISTS admin_backup_codes (
    id SERIAL PRIMARY KEY,
    admin_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    code_hash VARCHAR(128) NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_backup_codes_admin ON admin_backup_codes (admin_id) WHERE used_at IS NULL;

-- Signed-in sessions. Only a hash of the cookie is kept.
-- stage = password: password was right, waiting for the code. full = signed in.
CREATE TABLE IF NOT EXISTS admin_sessions (
    id SERIAL PRIMARY KEY,
    admin_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    token_hash VARCHAR(128) NOT NULL UNIQUE,
    csrf_token VARCHAR(128) NOT NULL,
    stage VARCHAR(10) NOT NULL CHECK (stage IN ('password', 'full')),
    ip VARCHAR(80),
    user_agent VARCHAR(300),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions (admin_id) WHERE revoked_at IS NULL;

-- Everything people do in the admin dashboard. Rows can be added, never changed or removed.
CREATE TABLE IF NOT EXISTS admin_activity_log (
    id BIGSERIAL PRIMARY KEY,
    -- Plain number, not a link, so removing a person never has to change old log rows.
    admin_id INTEGER,
    admin_name VARCHAR(120),
    admin_email VARCHAR(255),
    kind VARCHAR(12) NOT NULL CHECK (kind IN ('signin', 'change', 'failed')),
    action VARCHAR(60) NOT NULL,
    detail TEXT,
    ip VARCHAR(80),
    user_agent VARCHAR(300),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_activity_log_time ON admin_activity_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_activity_log_kind_time ON admin_activity_log (kind, created_at DESC);

CREATE OR REPLACE FUNCTION admin_activity_log_append_only()
RETURNS TRIGGER AS $$
BEGIN
    -- Rows older than 2 years may be cleared out; nothing newer can be changed or removed.
    IF TG_OP = 'DELETE' AND OLD.created_at < NOW() - INTERVAL '2 years' THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'The admin activity log cannot be changed';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER admin_activity_log_no_edit
    BEFORE UPDATE OR DELETE ON admin_activity_log
    FOR EACH ROW EXECUTE FUNCTION admin_activity_log_append_only();

-- Keep these tables away from the public Supabase API. The server reaches them directly.
ALTER TABLE admin_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_backup_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_activity_log ENABLE ROW LEVEL SECURITY;
