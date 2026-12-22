-- =============================================================================
-- KulaLend OS v2.2 — Production Multi-Tenant Auth, Projects, Storage & RLS SQL
-- Safe to re-run (idempotent). Copy & Run in Supabase SQL Editor.
-- =============================================================================
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. User Profiles (Synced automatically on Auth Sign Up)
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name text,
  email text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.profiles (id, full_name, email)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'full_name', split_part(NEW.email, '@', 1)),
    NEW.email
  )
  ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        full_name = COALESCE(NULLIF(EXCLUDED.full_name, ''), public.profiles.full_name);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- 2. Multi-Tenant Projects (Each Project = Isolated Savings Club, Lending Pool, or Hybrid)
CREATE TABLE IF NOT EXISTS public.projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  mode text NOT NULL DEFAULT 'lending' CHECK (mode IN ('savings', 'lending', 'hybrid')),
  join_code text UNIQUE NOT NULL,
  created_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  state_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 3. Project Members (RBAC: owner, admin, member)
CREATE TABLE IF NOT EXISTS public.project_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  email text,
  full_name text,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_project_members_user ON public.project_members(user_id);
CREATE INDEX IF NOT EXISTS idx_project_members_project ON public.project_members(project_id);

-- 4. Multi-Tenant Bank-Alert Unmatched Deposits & Audit Ledger Mirror
CREATE TABLE IF NOT EXISTS public.unmatched_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES public.projects(id) ON DELETE CASCADE,
  external_id text UNIQUE NOT NULL,
  bank_sender text,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  raw_text text,
  status text NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Matched')),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.unmatched_deposits
  ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES public.projects(id) ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS public.ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES public.projects(id) ON DELETE CASCADE,
  workspace_id text NOT NULL DEFAULT 'default-lender',
  external_id text UNIQUE,
  entry_type text NOT NULL,
  party_name text NOT NULL,
  amount_cents bigint NOT NULL,
  is_cash boolean NOT NULL DEFAULT true,
  reference text,
  pop_storage_path text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.ledger_entries
  ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES public.projects(id) ON DELETE CASCADE;

-- 5. Private Storage Bucket for FICA IDs and Proof-of-Payment (POP) Slips
INSERT INTO storage.buckets (id, name, public)
VALUES ('kulalend-docs', 'kulalend-docs', false)
ON CONFLICT (id) DO NOTHING;

-- 6. Non-Recursive Tenant Membership Helpers (SECURITY DEFINER)
CREATE OR REPLACE FUNCTION public.is_project_member(p_project_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.project_members
    WHERE project_id = p_project_id AND user_id = auth.uid()
  );
$$;

CREATE OR REPLACE FUNCTION public.is_project_admin(p_project_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.project_members
    WHERE project_id = p_project_id
      AND user_id = auth.uid()
      AND role IN ('owner', 'admin')
  );
$$;

-- 7. Atomic Project Creation & Join-By-Code RPCs
CREATE OR REPLACE FUNCTION public.create_project_with_owner(
  p_name text,
  p_mode text DEFAULT 'lending',
  p_state jsonb DEFAULT '{}'::jsonb,
  p_full_name text DEFAULT NULL
)
RETURNS public.projects
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_email text;
  v_name text;
  v_code text;
  v_proj public.projects;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  IF p_mode NOT IN ('savings', 'lending', 'hybrid') THEN
    RAISE EXCEPTION 'Invalid project mode: %', p_mode;
  END IF;

  SELECT email, COALESCE(NULLIF(p_full_name, ''), full_name, split_part(email, '@', 1))
    INTO v_email, v_name
    FROM public.profiles WHERE id = v_uid;

  IF v_email IS NULL THEN
    SELECT email, COALESCE(NULLIF(p_full_name, ''), split_part(email, '@', 1))
      INTO v_email, v_name
      FROM auth.users WHERE id = v_uid;
  END IF;

  v_code := 'KL-' || upper(substr(md5(gen_random_uuid()::text), 1, 6));

  INSERT INTO public.projects (name, mode, join_code, created_by, state_json)
  VALUES (trim(p_name), p_mode, v_code, v_uid, COALESCE(p_state, '{}'::jsonb))
  RETURNING * INTO v_proj;

  INSERT INTO public.project_members (project_id, user_id, email, full_name, role)
  VALUES (v_proj.id, v_uid, v_email, v_name, 'owner');

  RETURN v_proj;
END;
$$;

CREATE OR REPLACE FUNCTION public.join_project_by_code(
  p_join_code text,
  p_full_name text DEFAULT NULL
)
RETURNS public.projects
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_email text;
  v_name text;
  v_proj public.projects;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT * INTO v_proj
    FROM public.projects
   WHERE upper(join_code) = upper(trim(p_join_code));

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No project found with join code %', p_join_code;
  END IF;

  SELECT email, COALESCE(NULLIF(p_full_name, ''), full_name, split_part(email, '@', 1))
    INTO v_email, v_name
    FROM public.profiles WHERE id = v_uid;

  IF v_email IS NULL THEN
    SELECT email, COALESCE(NULLIF(p_full_name, ''), split_part(email, '@', 1))
      INTO v_email, v_name
      FROM auth.users WHERE id = v_uid;
  END IF;

  INSERT INTO public.project_members (project_id, user_id, email, full_name, role)
  VALUES (v_proj.id, v_uid, v_email, v_name, 'member')
  ON CONFLICT (project_id, user_id) DO NOTHING;

  RETURN v_proj;
END;
$$;

REVOKE ALL ON FUNCTION public.create_project_with_owner(text, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_project_with_owner(text, text, jsonb, text) TO authenticated;

REVOKE ALL ON FUNCTION public.join_project_by_code(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.join_project_by_code(text, text) TO authenticated;

-- 8. Strict Row-Level Security (Tenant Isolation via auth.uid())
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.unmatched_deposits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger_entries ENABLE ROW LEVEL SECURITY;

-- Remove old v1.0 pilot policies if present
DROP POLICY IF EXISTS "Authenticated workspace access" ON public.workspaces;
DROP POLICY IF EXISTS "Authenticated unmatched access" ON public.unmatched_deposits;
DROP POLICY IF EXISTS "Authenticated ledger access" ON public.ledger_entries;

-- Profiles: users read/update only their own profile
DROP POLICY IF EXISTS "profiles_select_own" ON public.profiles;
CREATE POLICY "profiles_select_own" ON public.profiles
  FOR SELECT USING (id = auth.uid());

DROP POLICY IF EXISTS "profiles_update_own" ON public.profiles;
CREATE POLICY "profiles_update_own" ON public.profiles
  FOR UPDATE USING (id = auth.uid()) WITH CHECK (id = auth.uid());

-- Projects: strict tenant isolation
DROP POLICY IF EXISTS "projects_select_member" ON public.projects;
CREATE POLICY "projects_select_member" ON public.projects
  FOR SELECT USING (public.is_project_member(id));

DROP POLICY IF EXISTS "projects_update_member" ON public.projects;
CREATE POLICY "projects_update_member" ON public.projects
  FOR UPDATE USING (public.is_project_member(id)) WITH CHECK (public.is_project_member(id));

DROP POLICY IF EXISTS "projects_delete_owner" ON public.projects;
CREATE POLICY "projects_delete_owner" ON public.projects
  FOR DELETE USING (created_by = auth.uid());

-- Project Members: members view roster; admins manage roles/removals
DROP POLICY IF EXISTS "project_members_select" ON public.project_members;
CREATE POLICY "project_members_select" ON public.project_members
  FOR SELECT USING (public.is_project_member(project_id));

DROP POLICY IF EXISTS "project_members_update_admin" ON public.project_members;
CREATE POLICY "project_members_update_admin" ON public.project_members
  FOR UPDATE USING (public.is_project_admin(project_id));

DROP POLICY IF EXISTS "project_members_delete_admin" ON public.project_members;
CREATE POLICY "project_members_delete_admin" ON public.project_members
  FOR DELETE USING (public.is_project_admin(project_id) OR user_id = auth.uid());

-- Unmatched Deposits & Ledger Entries: isolated by project_id
DROP POLICY IF EXISTS "unmatched_tenant_access" ON public.unmatched_deposits;
DROP POLICY IF EXISTS "unmatched_select_member" ON public.unmatched_deposits;
CREATE POLICY "unmatched_select_member" ON public.unmatched_deposits
  FOR SELECT USING (public.is_project_member(project_id));
DROP POLICY IF EXISTS "unmatched_insert_admin" ON public.unmatched_deposits;
CREATE POLICY "unmatched_insert_admin" ON public.unmatched_deposits
  FOR INSERT WITH CHECK (public.is_project_admin(project_id));
DROP POLICY IF EXISTS "unmatched_update_admin" ON public.unmatched_deposits;
CREATE POLICY "unmatched_update_admin" ON public.unmatched_deposits
  FOR UPDATE USING (public.is_project_admin(project_id))
  WITH CHECK (public.is_project_admin(project_id));
DROP POLICY IF EXISTS "unmatched_delete_admin" ON public.unmatched_deposits;
CREATE POLICY "unmatched_delete_admin" ON public.unmatched_deposits
  FOR DELETE USING (public.is_project_admin(project_id));

DROP POLICY IF EXISTS "ledger_tenant_access" ON public.ledger_entries;
DROP POLICY IF EXISTS "ledger_select_member" ON public.ledger_entries;
CREATE POLICY "ledger_select_member" ON public.ledger_entries
  FOR SELECT USING (public.is_project_member(project_id));
DROP POLICY IF EXISTS "ledger_insert_admin" ON public.ledger_entries;
CREATE POLICY "ledger_insert_admin" ON public.ledger_entries
  FOR INSERT WITH CHECK (public.is_project_admin(project_id));
DROP POLICY IF EXISTS "ledger_update_admin" ON public.ledger_entries;
CREATE POLICY "ledger_update_admin" ON public.ledger_entries
  FOR UPDATE USING (public.is_project_admin(project_id))
  WITH CHECK (public.is_project_admin(project_id));
DROP POLICY IF EXISTS "ledger_delete_admin" ON public.ledger_entries;
CREATE POLICY "ledger_delete_admin" ON public.ledger_entries
  FOR DELETE USING (public.is_project_admin(project_id));

-- 9. Private Storage Bucket RLS Policies (Tenant-Scoped by <project_id>/... folder)
DROP POLICY IF EXISTS "kulalend_docs_select_member" ON storage.objects;
CREATE POLICY "kulalend_docs_select_member" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'kulalend-docs'
    AND (storage.foldername(name))[1] ~ '^[0-9a-fA-F-]{36}$'
    AND public.is_project_member(((storage.foldername(name))[1])::uuid)
  );

DROP POLICY IF EXISTS "kulalend_docs_insert_member" ON storage.objects;
CREATE POLICY "kulalend_docs_insert_member" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'kulalend-docs'
    AND (storage.foldername(name))[1] ~ '^[0-9a-fA-F-]{36}$'
    AND public.is_project_member(((storage.foldername(name))[1])::uuid)
  );

DROP POLICY IF EXISTS "kulalend_docs_delete_admin" ON storage.objects;
CREATE POLICY "kulalend_docs_delete_admin" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'kulalend-docs'
    AND (storage.foldername(name))[1] ~ '^[0-9a-fA-F-]{36}$'
    AND public.is_project_admin(((storage.foldername(name))[1])::uuid)
  );

-- 10. Server-Side Guard: Prevent non-admin members from altering project metadata
CREATE OR REPLACE FUNCTION public.guard_project_metadata_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_project_admin(OLD.id) THEN
    IF NEW.name IS DISTINCT FROM OLD.name
       OR NEW.mode IS DISTINCT FROM OLD.mode
       OR NEW.join_code IS DISTINCT FROM OLD.join_code
       OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'Only project owners or admins can modify project metadata';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_project_metadata ON public.projects;
CREATE TRIGGER trg_guard_project_metadata
  BEFORE UPDATE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.guard_project_metadata_update();
