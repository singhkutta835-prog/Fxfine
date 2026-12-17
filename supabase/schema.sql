-- ============================================================================
-- FxFine Replay — Supabase Schema, Phone-Lock Constraints & Server-Time RPC
-- Target Project: https://zhgyooxbisocdqcnqlzd.supabase.co
-- Safe to run multiple times (idempotent) on fresh or existing databases.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 0. Canonical phone normalization helper (matches client normalizePhone)
CREATE OR REPLACE FUNCTION public.fxfine_normalize_phone(raw_phone text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  digits text;
BEGIN
  IF raw_phone IS NULL THEN
    RETURN NULL;
  END IF;
  digits := regexp_replace(btrim(raw_phone), '[^0-9]+', '', 'g');
  IF digits = '' THEN
    RETURN NULL;
  END IF;
  IF length(digits) > 10 AND left(digits, 2) = '00' THEN
    digits := substr(digits, 3);
  END IF;
  IF length(digits) = 11 AND left(digits, 1) = '0' THEN
    digits := substr(digits, 2);
  END IF;
  IF length(digits) = 12 AND left(digits, 2) = '91' THEN
    digits := substr(digits, 3);
  END IF;
  RETURN NULLIF(digits, '');
END;
$$;

-- 1. public.app_users
CREATE TABLE IF NOT EXISTS public.app_users (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name          text        NOT NULL,
  email              text        NOT NULL,
  phone              text        NOT NULL,
  plan               text        NOT NULL DEFAULT 'trial',
  trial_expires_at   timestamptz NULL,
  premium_expires_at timestamptz NULL,
  revoked              boolean     NOT NULL DEFAULT false,
  last_seen_at         timestamptz NULL,
  last_active_at       timestamptz NULL,
  active_device_id     text        NULL,
  active_session_token text        NULL,
  login_count          integer     NOT NULL DEFAULT 0,
  abuse_flag           boolean     NOT NULL DEFAULT false,
  abuse_reason         text        NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_users_email_unique UNIQUE (email),
  CONSTRAINT app_users_phone_unique UNIQUE (phone),
  CONSTRAINT app_users_full_name_nonempty CHECK (btrim(full_name) <> ''),
  CONSTRAINT app_users_phone_nonempty CHECK (btrim(phone) <> ''),
  CONSTRAINT app_users_plan_check CHECK (plan IN ('trial', 'premium', 'expired', 'revoked'))
);

-- Safe column additions when migrating an existing pre-direct-auth table
ALTER TABLE public.app_users
  ADD COLUMN IF NOT EXISTS full_name            text        NULL,
  ADD COLUMN IF NOT EXISTS phone                text        NULL,
  ADD COLUMN IF NOT EXISTS plan                 text        NOT NULL DEFAULT 'trial',
  ADD COLUMN IF NOT EXISTS trial_expires_at     timestamptz NULL,
  ADD COLUMN IF NOT EXISTS premium_expires_at   timestamptz NULL,
  ADD COLUMN IF NOT EXISTS revoked              boolean     NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_seen_at         timestamptz NULL,
  ADD COLUMN IF NOT EXISTS last_active_at       timestamptz NULL,
  ADD COLUMN IF NOT EXISTS active_device_id     text        NULL,
  ADD COLUMN IF NOT EXISTS active_session_token text        NULL,
  ADD COLUMN IF NOT EXISTS login_count          integer     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS abuse_flag           boolean     NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS abuse_reason         text        NULL,
  ADD COLUMN IF NOT EXISTS created_at           timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at           timestamptz NOT NULL DEFAULT now();

UPDATE public.app_users
SET last_active_at = last_seen_at
WHERE last_active_at IS NULL AND last_seen_at IS NOT NULL;

-- Backfill missing full_name & normalize existing email/phone rows safely
UPDATE public.app_users
SET full_name = COALESCE(
      NULLIF(btrim(initcap(regexp_replace(split_part(email, '@', 1), '[._-]+', ' ', 'g'))), ''),
      'Trader'
    )
WHERE full_name IS NULL OR btrim(full_name) = '';

UPDATE public.app_users
SET email = lower(btrim(email))
WHERE email <> lower(btrim(email));

UPDATE public.app_users
SET phone = public.fxfine_normalize_phone(phone)
WHERE phone IS NOT NULL
  AND phone IS DISTINCT FROM public.fxfine_normalize_phone(phone);

-- Enforce NOT NULL & unique constraints idempotently on migrated tables
DO $$
DECLARE
  missing_phone_count integer;
  dup_phone_count integer;
  dup_email_count integer;
BEGIN
  ALTER TABLE public.app_users ALTER COLUMN full_name SET NOT NULL;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.app_users'::regclass
      AND conname = 'app_users_full_name_nonempty'
  ) THEN
    ALTER TABLE public.app_users
      ADD CONSTRAINT app_users_full_name_nonempty CHECK (btrim(full_name) <> '');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.app_users'::regclass
      AND conname = 'app_users_phone_nonempty'
  ) THEN
    ALTER TABLE public.app_users
      ADD CONSTRAINT app_users_phone_nonempty CHECK (phone IS NULL OR btrim(phone) <> '');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.app_users'::regclass
      AND conname = 'app_users_plan_check'
  ) THEN
    ALTER TABLE public.app_users
      ADD CONSTRAINT app_users_plan_check CHECK (plan IN ('trial', 'premium', 'expired', 'revoked'));
  END IF;

  SELECT count(*) INTO dup_email_count FROM (
    SELECT lower(btrim(email)) FROM public.app_users GROUP BY 1 HAVING count(*) > 1
  ) t;
  IF dup_email_count = 0 THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.app_users'::regclass
        AND conname = 'app_users_email_unique'
    ) THEN
      ALTER TABLE public.app_users ADD CONSTRAINT app_users_email_unique UNIQUE (email);
    END IF;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_email_lower
      ON public.app_users (lower(btrim(email)));
  ELSE
    RAISE NOTICE 'Skipped app_users_email_unique: % duplicate email group(s) exist.', dup_email_count;
  END IF;

  SELECT count(*) INTO dup_phone_count FROM (
    SELECT phone FROM public.app_users WHERE phone IS NOT NULL GROUP BY 1 HAVING count(*) > 1
  ) t;
  IF dup_phone_count = 0 THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.app_users'::regclass
        AND conname = 'app_users_phone_unique'
    ) THEN
      ALTER TABLE public.app_users ADD CONSTRAINT app_users_phone_unique UNIQUE (phone);
    END IF;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_phone_norm
      ON public.app_users (public.fxfine_normalize_phone(phone))
      WHERE phone IS NOT NULL;
  ELSE
    RAISE NOTICE 'Skipped app_users_phone_unique: % duplicate phone group(s) exist. Deduplicate and re-run.', dup_phone_count;
  END IF;

  SELECT count(*) INTO missing_phone_count
  FROM public.app_users
  WHERE phone IS NULL OR btrim(phone) = '';
  IF missing_phone_count = 0 THEN
    ALTER TABLE public.app_users ALTER COLUMN phone SET NOT NULL;
  ELSE
    RAISE NOTICE 'Skipped SET NOT NULL on app_users.phone: % legacy row(s) have NULL phone. They will bind on next login.', missing_phone_count;
  END IF;
END $$;

-- Fast indexes for admin directory, phone lock, and expiry sweeps
CREATE INDEX IF NOT EXISTS idx_app_users_created_at
  ON public.app_users (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_app_users_plan_revoked_expiry
  ON public.app_users (plan, revoked, premium_expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_app_users_trial_expiry
  ON public.app_users (plan, trial_expires_at)
  WHERE plan = 'trial';

CREATE INDEX IF NOT EXISTS idx_app_users_last_active_at
  ON public.app_users (last_active_at DESC);

CREATE INDEX IF NOT EXISTS idx_app_users_abuse_flag
  ON public.app_users (abuse_flag)
  WHERE abuse_flag = true;

-- 2. public.premium_requests
CREATE TABLE IF NOT EXISTS public.premium_requests (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid        NULL REFERENCES public.app_users(id) ON DELETE SET NULL,
  full_name      text        NULL,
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
  CONSTRAINT premium_requests_plan_days_check CHECK (plan_days IN (30, 60, 365)),
  CONSTRAINT premium_requests_status_check CHECK (status IN ('pending', 'approved', 'rejected'))
);

ALTER TABLE public.premium_requests
  ADD COLUMN IF NOT EXISTS user_id        uuid        NULL REFERENCES public.app_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS full_name      text        NULL,
  ADD COLUMN IF NOT EXISTS phone          text        NULL,
  ADD COLUMN IF NOT EXISTS screenshot_url text        NULL,
  ADD COLUMN IF NOT EXISTS plan_days      integer     NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS status         text        NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS created_at     timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS reviewed_at    timestamptz NULL;

-- Ensure UTR unique constraint exists on pre-existing tables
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

  -- Enforce fixed tier durations (₹99=30d, ₹160=60d, ₹999=365d) on all new/updated rows
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.premium_requests'::regclass
      AND conname = 'premium_requests_plan_days_check'
  ) THEN
    ALTER TABLE public.premium_requests
      DROP CONSTRAINT premium_requests_plan_days_check;
  END IF;
  ALTER TABLE public.premium_requests
    ADD CONSTRAINT premium_requests_plan_days_check CHECK (plan_days IN (30, 60, 365)) NOT VALID;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_premium_requests_utr_norm
  ON public.premium_requests (upper(btrim(utr)));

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

-- 3b. public.app_events (lightweight milestone telemetry — strictly 3 event types)
CREATE TABLE IF NOT EXISTS public.app_events (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type  text        NOT NULL,
  user_id     uuid        NULL REFERENCES public.app_users(id) ON DELETE SET NULL,
  email       text        NULL,
  phone       text        NULL,
  actor_email text        NULL,
  details     jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_events_type_check CHECK (event_type IN ('user_registered', 'premium_approved', 'premium_revoked'))
);

CREATE INDEX IF NOT EXISTS idx_app_events_created_at
  ON public.app_events (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_app_events_type_created
  ON public.app_events (event_type, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_app_events_user_id
  ON public.app_events (user_id);

-- 4. Normalization & updated_at trigger helpers
CREATE OR REPLACE FUNCTION public.fxfine_normalize_user_and_touch()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.full_name := btrim(coalesce(NEW.full_name, ''));
  IF NEW.full_name = '' THEN
    RAISE EXCEPTION 'full_name cannot be empty' USING ERRCODE = '23514';
  END IF;

  NEW.email := lower(btrim(coalesce(NEW.email, '')));
  IF NEW.email = '' THEN
    RAISE EXCEPTION 'email cannot be empty' USING ERRCODE = '23514';
  END IF;

  NEW.phone := public.fxfine_normalize_phone(NEW.phone);
  IF TG_OP = 'INSERT' AND (NEW.phone IS NULL OR NEW.phone = '') THEN
    RAISE EXCEPTION 'phone cannot be empty' USING ERRCODE = '23502';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.phone IS NOT NULL AND (NEW.phone IS NULL OR NEW.phone = '') THEN
    RAISE EXCEPTION 'phone cannot be cleared once bound' USING ERRCODE = '23514';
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
  NEW.full_name := NULLIF(btrim(coalesce(NEW.full_name, '')), '');
  NEW.email := lower(btrim(coalesce(NEW.email, '')));
  NEW.phone := public.fxfine_normalize_phone(NEW.phone);
  NEW.utr := upper(regexp_replace(btrim(coalesce(NEW.utr, '')), '\s+', '', 'g'));
  IF NEW.utr = '' THEN
    RAISE EXCEPTION 'utr cannot be empty' USING ERRCODE = '23514';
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

-- 5b. Curated 1m CSV sources registry (read-only to client apps; managed by admin)
CREATE TABLE IF NOT EXISTS public.csv_sources (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol         text        NOT NULL,
  label          text        NOT NULL,
  description    text        NULL,
  download_url   text        NOT NULL,
  provider       text        NULL,
  timeframe      text        NOT NULL DEFAULT '1m',
  start_date     date        NULL,
  end_date       date        NULL,
  is_direct_csv  boolean     NOT NULL DEFAULT true,
  is_active      boolean     NOT NULL DEFAULT true,
  priority       integer     NOT NULL DEFAULT 100,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT csv_sources_symbol_nonempty CHECK (btrim(symbol) <> ''),
  CONSTRAINT csv_sources_label_nonempty CHECK (btrim(label) <> ''),
  CONSTRAINT csv_sources_url_https CHECK (download_url ~* '^https://'),
  CONSTRAINT csv_sources_timeframe_1m CHECK (lower(btrim(timeframe)) IN ('1m', '1min', '1 minute')),
  CONSTRAINT csv_sources_date_order CHECK (end_date IS NULL OR start_date IS NULL OR start_date <= end_date)
);

CREATE INDEX IF NOT EXISTS idx_csv_sources_symbol_active
  ON public.csv_sources (upper(btrim(symbol)), is_active);

CREATE INDEX IF NOT EXISTS idx_csv_sources_active_priority
  ON public.csv_sources (is_active, priority ASC, created_at DESC);

-- 6. Direct Data API access permissions (matches client publishable-key setup)
-- NOTE: For stricter production isolation, enable RLS and authenticate users
--       with verified sessions / Edge Functions before public rollout.
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.app_users TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.premium_requests TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_workspace TO anon, authenticated;
GRANT SELECT, INSERT ON public.app_events TO anon, authenticated;
GRANT SELECT ON public.csv_sources TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_server_now() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fxfine_normalize_phone(text) TO anon, authenticated;

ALTER TABLE public.app_users DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.premium_requests DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_workspace DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_events DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.csv_sources DISABLE ROW LEVEL SECURITY;

-- Refresh PostgREST schema cache
NOTIFY pgrst, 'reload schema';
