-- Hire-Placio external job-provider staging.
-- This deliberately leaves public.jobs unchanged.
CREATE TABLE IF NOT EXISTS public.job_provider_imports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider TEXT NOT NULL CHECK (provider IN ('jobsforce', 'jooble', 'greenhouse')),
    external_id TEXT NOT NULL,
    board_token TEXT,
    title TEXT NOT NULL,
    company_name TEXT,
    location TEXT,
    job_url TEXT NOT NULL,
    apply_url TEXT,
    description TEXT,
    job_type TEXT,
    work_mode TEXT,
    salary_text TEXT,
    posted_at TIMESTAMPTZ,
    provider_updated_at TIMESTAMPTZ,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    review_status TEXT NOT NULL DEFAULT 'pending'
      CHECK (review_status IN ('pending', 'approved', 'rejected', 'expired')),
    linked_job_id UUID REFERENCES public.jobs(id) ON DELETE SET NULL,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ,
    reviewed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_job_provider_external UNIQUE (provider, external_id)
);

CREATE INDEX IF NOT EXISTS idx_job_provider_imports_review
  ON public.job_provider_imports (review_status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_provider_imports_expiry
  ON public.job_provider_imports (expires_at)
  WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_job_provider_imports_provider
  ON public.job_provider_imports (provider, last_seen_at DESC);

-- No automatic publication. Imported jobs remain pending until an admin approves them.
