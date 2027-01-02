-- =====================================================
-- DocSafe Vault — Complete Supabase Database Setup SQL
-- =====================================================
-- Safe to run on:
--   (1) A brand-new Supabase project
--   (2) Ayaan's existing Supabase project (adds expiry columns without losing data)
-- =====================================================

-- Required for gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Documents Table (creates if missing)
CREATE TABLE IF NOT EXISTS public.documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    file_name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Other',
    status TEXT NOT NULL DEFAULT 'Pending Review',
    file_path TEXT NOT NULL,
    expiry_date DATE,
    expiry_source TEXT NOT NULL DEFAULT 'none',
    expiry_note TEXT,
    reminder_days INTEGER NOT NULL DEFAULT 30,
    owner_profile TEXT NOT NULL DEFAULT 'Self',
    folder_name TEXT,
    physical_location TEXT,
    display_name TEXT,
    reminded_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Upgrade existing tables safely (adds new Expiry Date Tracking columns)
ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS expiry_date DATE;

ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS expiry_source TEXT NOT NULL DEFAULT 'none';

ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS expiry_note TEXT;

ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS reminder_days INTEGER NOT NULL DEFAULT 30;

-- Phase 3 Daily-Life Metadata Columns (safe to re-run on existing tables)
ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS owner_profile TEXT NOT NULL DEFAULT 'Self';

ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS folder_name TEXT;

ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS physical_location TEXT;

ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS display_name TEXT;

ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ;

-- Optional sanity constraints (dropped & recreated so script is idempotent)
ALTER TABLE public.documents
    DROP CONSTRAINT IF EXISTS documents_expiry_source_check;

ALTER TABLE public.documents
    ADD CONSTRAINT documents_expiry_source_check
    CHECK (expiry_source IN ('none', 'ai_detected', 'manual', 'uncertain'));

ALTER TABLE public.documents
    DROP CONSTRAINT IF EXISTS documents_reminder_days_check;

ALTER TABLE public.documents
    ADD CONSTRAINT documents_reminder_days_check
    CHECK (reminder_days IN (30, 60, 90));

-- 3. Helpful index for fast per-user & expiry queries
CREATE INDEX IF NOT EXISTS idx_documents_user_created
    ON public.documents (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_documents_user_expiry
    ON public.documents (user_id, expiry_date)
    WHERE expiry_date IS NOT NULL;

-- 4. Table Permissions & Row Level Security (RLS)
GRANT SELECT, INSERT, UPDATE, DELETE
ON TABLE public.documents
TO authenticated;

ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own documents"
ON public.documents;

CREATE POLICY "Users can view their own documents"
ON public.documents
FOR SELECT
TO authenticated
USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert their own documents"
ON public.documents;

CREATE POLICY "Users can insert their own documents"
ON public.documents
FOR INSERT
TO authenticated
WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update their own documents"
ON public.documents;

CREATE POLICY "Users can update their own documents"
ON public.documents
FOR UPDATE
TO authenticated
USING (auth.uid() = user_id)
WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete their own documents"
ON public.documents;

CREATE POLICY "Users can delete their own documents"
ON public.documents
FOR DELETE
TO authenticated
USING (auth.uid() = user_id);

-- 5. Private Storage Bucket ("doc-vault") & Per-User Policies
INSERT INTO storage.buckets (id, name, public)
VALUES ('doc-vault', 'doc-vault', false)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Users can upload their own vault files"
ON storage.objects;

CREATE POLICY "Users can upload their own vault files"
ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'doc-vault'
    AND (storage.foldername(name))[1] = auth.uid()::text
);

DROP POLICY IF EXISTS "Users can read their own vault files"
ON storage.objects;

CREATE POLICY "Users can read their own vault files"
ON storage.objects
FOR SELECT
TO authenticated
USING (
    bucket_id = 'doc-vault'
    AND (storage.foldername(name))[1] = auth.uid()::text
);

DROP POLICY IF EXISTS "Users can delete their own vault files"
ON storage.objects;

CREATE POLICY "Users can delete their own vault files"
ON storage.objects
FOR DELETE
TO authenticated
USING (
    bucket_id = 'doc-vault'
    AND (storage.foldername(name))[1] = auth.uid()::text
);
