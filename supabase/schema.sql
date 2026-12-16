-- ============================================================================
-- FxFine Replay — Supabase Schema, Constraints, Indexes & Server-Time RPC
-- Target Project: https://zhgyooxbisocdgcnqlzd.supabase.co
-- Safe to run multiple times (idempotent).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. public.app_users
CREATE TABLE IF NOT EXISTS public.app_users (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email              text        NOT NULL,
  phone              text        NULL,
  plan               text        NOT NULL DEFAULT 'trial',
  trial_expires_at   timestamptz NULL,
  premium_expires_at timestamptz NULL,
  revoked            boolean     NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_users_email_unique UNIQUE (email),
  CONSTRAINT app_users_plan_check CHECK (plan IN ('trial', 'premium', 'expired', 'revoked'))
);

-- Ensure columns/constraints exist if migrating an older table
ALTER TABLE public.app_users
  ADD COLUMN IF NOT EXISTS phone              text        NULL,
  ADD COLUMN IF NOT EXISTS plan               text        NOT NULL DEFAULT 'trial',
  ADD COLUMN IF NOT EXISTS trial_expires_at   timestamptz NULL,
  ADD COLUMN IF NOT EXISTS premium_expires_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS revoked            boolean     NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS created_at         timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at         timestamptz NOT NULL DEFAULT now();

-- Case-insensitive unique email protection
CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_email_lower
  ON public.app_users (lower(btrim(email)));

-- Fast lookup for active premium subscribers & expiry sweeps
CREATE INDEX IF NOT EXISTS idx_app_users_plan_revoked_expiry
  ON public.app_users (plan, revoked, premium_expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_app_users_trial_expiry
  ON public.app_users (plan, trial_expires_at)
  WHERE plan = 'trial';

-- 2. public.premium_requests
CREATE TABLE IF NOT EXISTS public.premium_requests (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid        NULL REFERENCES public.app_users(id) ON DELETE SET NULL,
  email          text        NOT NULL,
  phone          text        NULL,
  utr            text        NOT NULL,
  screenshot_url text        NULL,
  plan_days      integer     NOT NULL DEFAULT 30,
  status         text        NOT NULL DEFAULT 'pending',
  created_at     timestamptz NOT NULL DEFAULT now(),
  reviewed_at    timestamptz NULL,
  CONSTRAINT premium_requests_utr_unique UNIQUE (utr),
  CONSTRAINT premium_requests_utr_nonempty CHECK (btrim(utr) <> ''),
  CONSTRAINT premium_requests_plan_days_check CHECK (plan_days >= 1 AND plan_days <= 3650),
  CONSTRAINT premium_requests_status_check CHECK (status IN ('pending', 'approved', 'rejected'))
);

ALTER TABLE public.premium_requests
  ADD COLUMN IF NOT EXISTS user_id        uuid        NULL REFERENCES public.app_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS phone          text        NULL,
  ADD COLUMN IF NOT EXISTS screenshot_url text        NULL,
  ADD COLUMN IF NOT EXISTS plan_days      integer     NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS status         text        NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS created_at     timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS reviewed_at    timestamptz NULL;

-- Ensure UTR unique constraint exists even on pre-existing tables
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.premium_requests'::regclass
      AND conname = 'premium_requests_utr_unique'
  ) THEN
    ALTER TABLE public.premium_requests
      ADD CONSTRAINT premium_requests_utr_unique UNIQUE (utr);
  END IF;
END $$;

-- Case-insensitive + whitespace-trimmed duplicate UTR protection
CREATE UNIQUE INDEX IF NOT EXISTS idx_premium_requests_utr_norm
  ON public.premium_requests (upper(btrim(utr)));

-- Fast pending queue sorting & per-user history
CREATE INDEX IF NOT EXISTS idx_premium_requests_status_created
  ON public.premium_requests (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_premium_requests_email_created
  ON public.premium_requests (lower(btrim(email)), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_premium_requests_user_id
  ON public.premium_requests (user_id);

-- 3. public.user_workspace
CREATE TABLE IF NOT EXISTS public.user_workspace (
  user_id    uuid        PRIMARY KEY REFERENCES public.app_users(id) ON DELETE CASCADE,
  state_json jsonb       NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_workspace_updated_at
  ON public.user_workspace (updated_at DESC);

-- 4. Normalization & updated_at trigger helpers
CREATE OR REPLACE FUNCTION public.fxfine_normalize_user_and_touch()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.email := lower(btrim(NEW.email));
  IF NEW.phone IS NOT NULL AND btrim(NEW.phone) = '' THEN
    NEW.phone := NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_app_users_normalize ON public.app_users;
CREATE TRIGGER trg_app_users_normalize
  BEFORE INSERT OR UPDATE ON public.app_users
  FOR EACH ROW
  EXECUTE FUNCTION public.fxfine_normalize_user_and_touch();

CREATE OR REPLACE FUNCTION public.fxfine_normalize_premium_request()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.email := lower(btrim(NEW.email));
  NEW.utr := upper(regexp_replace(btrim(NEW.utr), '\s+', '', 'g'));
  IF NEW.phone IS NOT NULL AND btrim(NEW.phone) = '' THEN
    NEW.phone := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_premium_requests_normalize ON public.premium_requests;
CREATE TRIGGER trg_premium_requests_normalize
  BEFORE INSERT OR UPDATE ON public.premium_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.fxfine_normalize_premium_request();

-- 5. Authoritative UTC server-time RPC (prevents client clock tampering)
CREATE OR REPLACE FUNCTION public.get_server_now()
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT now();
$$;

-- 6. Direct Data API access permissions (matches client publishable-key setup)
-- NOTE: For stricter production isolation, enable RLS and route admin writes
--       through authenticated JWT claims or a Supabase Edge Function.
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.app_users TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.premium_requests TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_workspace TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_server_now() TO anon, authenticated;

ALTER TABLE public.app_users DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.premium_requests DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_workspace DISABLE ROW LEVEL SECURITY;

-- Refresh PostgREST schema cache
NOTIFY pgrst, 'reload schema';
