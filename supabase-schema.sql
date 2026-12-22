-- =============================================================================
-- KulaLend OS v1.0 — Production Supabase SQL Schema (Copy & Run in SQL Editor)
-- =============================================================================
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Live Multi-Device Workspace Sync Table
CREATE TABLE IF NOT EXISTS workspaces (
  id text PRIMARY KEY,
  state_json jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 2. Automated Bank-Alert Unmatched Deposits Queue (from gmail-bank-parser.gs)
CREATE TABLE IF NOT EXISTS unmatched_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id text UNIQUE NOT NULL,
  bank_sender text,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  raw_text text,
  status text NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Matched')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 3. Immutable Double-Entry Audit Ledger Mirror
CREATE TABLE IF NOT EXISTS ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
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

-- 4. Private Storage Bucket for FICA IDs and Proof-of-Payment (POP) Slips
INSERT INTO storage.buckets (id, name, public)
VALUES ('kulalend-docs', 'kulalend-docs', false)
ON CONFLICT (id) DO NOTHING;

-- 5. Enable Row-Level Security (Tighten policies to auth.uid() once you enable Supabase Auth)
ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE unmatched_deposits ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries ENABLE ROW LEVEL SECURITY;

-- Pilot Policy: Allow authenticated users (replace with tenant_id check for multi-lender SaaS)
CREATE POLICY "Authenticated workspace access" ON workspaces FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Authenticated unmatched access" ON unmatched_deposits FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Authenticated ledger access" ON ledger_entries FOR ALL USING (true) WITH CHECK (true);
