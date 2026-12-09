-- Issue #90 (F1, F2, F10): enable RLS on the redaction tables and the
-- pipeline-run table, and tighten their grants.
-- ----------------------------------------------------------------------------
-- This migration enables Row Level Security on the three redaction tables
-- that previously had it intentionally off. The SELECT policies defined in
-- 20260914_manual_redaction_editor.sql are now activated. Grants are
-- tightened: service_role retains full access (needed by the system
-- Lambdas), anon access is revoked, and authenticated users access is
-- governed by the RLS policies below.
--
-- It also folds in what used to live in
-- ../migrations_deferred/lock_down_manual_redaction_tables.sql (now
-- deleted, issue #90): RLS on case_pipeline_runs plus its grants. The
-- owner-read policy for that table is in
-- 20261209_issue90_pipeline_rpcs_service_role.sql, which also takes the
-- pipeline_* RPCs away from anon — apply both, in filename order.
--
-- NOT YET APPLIED. Apply only after the APPLY / EXTRACT / OCR2ANO Lambdas
-- read SUPABASE_SERVICE_ROLE_KEY instead of SUPABASE_ANON_KEY (issue #90's
-- deploy order: key added to the Lambdas -> merge -> deploy Lambdas ->
-- apply migrations). They read and write these tables directly, and until
-- they run as the service role this migration would revoke the access they
-- still authenticate with, so applying it earlier makes redaction saves
-- fail (redaction_core no longer swallows those write errors either).
-- ----------------------------------------------------------------------------

-- Enable RLS on case_document_redactions
ALTER TABLE public.case_document_redactions ENABLE ROW LEVEL SECURITY;
-- Enable RLS on case_document_versions
ALTER TABLE public.case_document_versions ENABLE ROW LEVEL SECURITY;
-- Enable RLS on case_document_retention
ALTER TABLE public.case_document_retention ENABLE ROW LEVEL SECURITY;
-- Enable RLS on case_pipeline_runs (folded in from the deferred
-- lock-down migration; added by 20260918_case_pipeline_runs.sql, same
-- model). Its owner SELECT policy is in
-- 20261209_issue90_pipeline_rpcs_service_role.sql.
ALTER TABLE public.case_pipeline_runs ENABLE ROW LEVEL SECURITY;

-- Revoke the overly broad grants from the previous migration
REVOKE ALL ON public.case_document_redactions FROM anon;
REVOKE ALL ON public.case_document_versions FROM anon;
REVOKE ALL ON public.case_document_retention FROM anon;
REVOKE ALL ON public.case_document_redactions FROM authenticated;
REVOKE ALL ON public.case_document_versions FROM authenticated;
REVOKE ALL ON public.case_document_retention FROM authenticated;
-- Folded in from the deferred migration: blanket grants go, service_role
-- keeps everything (RLS doesn't apply to it, but the explicit grant matches
-- this schema's convention of being explicit rather than relying only on
-- the default service_role bypass). Unlike the deferred file, anon does NOT
-- get SELECT back on case_pipeline_runs — the browser only reads run rows
-- while signed in, and the RLS policy only ever matches a signed-in owner.
REVOKE ALL ON public.case_pipeline_runs FROM anon, authenticated;

-- Tighten grants: service_role retains full access (system Lambdas)
GRANT ALL ON public.case_document_redactions TO service_role;
GRANT ALL ON public.case_document_versions TO service_role;
GRANT ALL ON public.case_document_retention TO service_role;
GRANT ALL ON public.case_pipeline_runs TO service_role;

-- Authenticated users get SELECT access (governed by RLS policies)
GRANT SELECT ON public.case_document_redactions TO authenticated;
GRANT SELECT ON public.case_document_versions TO authenticated;
GRANT SELECT ON public.case_document_retention TO authenticated;
GRANT SELECT ON public.case_pipeline_runs TO authenticated;

-- anon access fully revoked on all four tables; even if a grant existed,
-- the RLS policies only ever match a signed-in user: auth.uid() is NULL
-- for anon (the three redaction-table policies), and effective_owner_id()
-- isn't executable by anon at all (20261003_revoke_public_execute_grants.sql,
-- the case_pipeline_runs policy).
