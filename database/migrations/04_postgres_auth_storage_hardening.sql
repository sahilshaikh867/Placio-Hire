-- ============================================================================
-- Migration 04: Pure PostgreSQL Auth, Password Reset, File Vault & Hardening
-- Ensures Nexo-Hire runs 100% natively on PostgreSQL with full security controls
-- ============================================================================

-- 1. Schema migration ledger
CREATE TABLE IF NOT EXISTS public.schema_migrations (
    version TEXT PRIMARY KEY,
    checksum TEXT,
    applied_at TIMESTAMPTZ DEFAULT now()
);

-- 2. Add resume_path column to profiles
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS resume_path TEXT;

-- 3. Native PostgreSQL User Credentials (bcrypt + brute-force lockout)
CREATE TABLE IF NOT EXISTS public.user_credentials (
    user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    failed_login_attempts INT NOT NULL DEFAULT 0,
    locked_until TIMESTAMPTZ,
    password_updated_at TIMESTAMPTZ DEFAULT now(),
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE public.user_credentials ADD COLUMN IF NOT EXISTS failed_login_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE public.user_credentials ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;
ALTER TABLE public.user_credentials ADD COLUMN IF NOT EXISTS password_updated_at TIMESTAMPTZ DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_user_credentials_email ON public.user_credentials(email);

-- 4. Database-backed Single-Use OTP Verifications (with attempt tracking)
CREATE TABLE IF NOT EXISTS public.otp_verifications (
    email TEXT PRIMARY KEY,
    otp_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'candidate',
    attempts INT NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE public.otp_verifications ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_otp_verifications_expires ON public.otp_verifications(expires_at);

-- 5. Single-Use Password Reset Tokens (HMAC SHA-256 hashed, 30-min TTL)
CREATE TABLE IF NOT EXISTS public.password_resets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_password_resets_user ON public.password_resets(user_id);
CREATE INDEX IF NOT EXISTS idx_password_resets_email ON public.password_resets(email);
CREATE INDEX IF NOT EXISTS idx_password_resets_expires ON public.password_resets(expires_at);

-- 6. Native PostgreSQL File Vault (Replaces external object storage dependency)
CREATE TABLE IF NOT EXISTS public.stored_files (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    bucket TEXT NOT NULL CHECK (bucket IN ('profile-photos', 'resumes')),
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    byte_size INT NOT NULL CHECK (byte_size > 0 AND byte_size <= 10485760),
    content BYTEA NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE(user_id, bucket)
);

CREATE INDEX IF NOT EXISTS idx_stored_files_user_bucket ON public.stored_files(user_id, bucket);

-- 7. Attach automatic updated_at triggers to new mutable tables
DROP TRIGGER IF EXISTS trg_set_updated_at ON public.user_credentials;
CREATE TRIGGER trg_set_updated_at
    BEFORE UPDATE ON public.user_credentials
    FOR EACH ROW
    EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_set_updated_at ON public.stored_files;
CREATE TRIGGER trg_set_updated_at
    BEFORE UPDATE ON public.stored_files
    FOR EACH ROW
    EXECUTE FUNCTION public.set_updated_at();

-- 8. Row Level Security on new tables
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.otp_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.password_resets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stored_files ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can manage own stored files" ON public.stored_files;
CREATE POLICY "Users can manage own stored files" ON public.stored_files
    FOR ALL USING ((select auth.uid()) = user_id OR public.is_admin((select auth.uid())));
