-- Intern certificates (Dec 2026): each certificate gets an ID that employers can check on the
-- hidden page ingather.app/verify. Managed from the admin dashboard's Interns tab.
-- Safe to run more than once. It only creates new things; no existing table is changed.
-- Run it in Supabase: SQL Editor -> New query -> paste -> Run.

CREATE TABLE IF NOT EXISTS intern_certificates (
    id SERIAL PRIMARY KEY,

    -- The ID printed on the certificate, e.g. ING-7KQ4-X9M2. Random, so nobody can guess another.
    code VARCHAR(20) NOT NULL UNIQUE,

    full_name VARCHAR(160) NOT NULL,
    role VARCHAR(160) NOT NULL,
    start_date DATE,
    end_date DATE,
    issued_on DATE NOT NULL DEFAULT CURRENT_DATE,

    -- The certificate itself (PNG, JPEG or PDF, up to 5 MB), kept here so no storage bucket is needed.
    file_data BYTEA,
    file_type VARCHAR(40),
    file_name VARCHAR(160),
    file_size INTEGER,

    -- A revoked certificate shows as "no longer valid" on the verify page.
    revoked_at TIMESTAMPTZ,

    -- How many times employers have checked it.
    verify_count INTEGER NOT NULL DEFAULT 0,
    last_verified_at TIMESTAMPTZ,

    created_by INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT intern_certificates_dates_check CHECK (start_date IS NULL OR end_date IS NULL OR end_date >= start_date),
    CONSTRAINT intern_certificates_file_type_check CHECK (file_type IS NULL OR file_type IN ('image/png', 'image/jpeg', 'application/pdf'))
);

CREATE INDEX IF NOT EXISTS idx_intern_certificates_created ON intern_certificates (created_at DESC);

-- The server reads and writes this table itself. Nobody can reach it through Supabase's public API.
ALTER TABLE intern_certificates ENABLE ROW LEVEL SECURITY;
