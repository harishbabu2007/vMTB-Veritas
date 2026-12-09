-- Issue #90: the pipeline_* RPCs become service_role-only, and
-- case_pipeline_runs gets an owner-read RLS policy.
--
-- DEPLOY ORDER (see the issue): the three document Lambdas
-- (VMTB-APPLY-REDACTION-CHANGES-V2, VMTB-EXTRACT-SUMMARIZE-V2,
-- VMTB-OCR2ANO-V2) must already be running on SUPABASE_SERVICE_ROLE_KEY
-- before this is applied. Applying it first breaks every pipeline run — the
-- Lambdas would get "permission denied for function pipeline_*" over the
-- anon key they still held.
--
-- Why
-- ---
-- These seven functions were granted to `anon` only because those Lambdas
-- authenticated with the anon key. That grant is public: anyone holding the
-- anon key (it ships in the frontend bundle) and a run id could call
-- pipeline_fail or pipeline_write_summary directly and flip another
-- person's case state — the gap recorded in
-- docs/LEGACY_AND_KNOWN_ISSUES.md. None of them is called from the
-- browser: every frontend RPC goes through
-- main/src/services/pipelineService.ts, which calls none of these, so
-- `authenticated` loses EXECUTE as well.
--
-- PUBLIC is revoked too, not just anon/authenticated: the implicit PUBLIC
-- EXECUTE grant is what anon inherits in the first place (see the header of
-- 20261003_revoke_public_execute_grants.sql, which deliberately excluded
-- `pipeline_*` "until the Lambdas move to a server key" — this is that
-- change).
--
-- All seven functions are SECURITY DEFINER and keep EXECUTE for
-- service_role, so the Lambdas keep working, and internal calls inside a
-- DEFINER body (pipeline_finish_anonymize -> pipeline_fail) still resolve —
-- the effective role there is the function owner, not the caller.
--
-- case_pipeline_runs
-- ------------------
-- RLS is enabled and its blanket grants are tightened in
-- 20261015_redaction_tables_rls_grants.sql (issue #90 folded
-- migrations_deferred/lock_down_manual_redaction_tables.sql into that
-- file). What that file cannot know is what the front end needs, so the
-- policy lives here: useDocumentEditSession.ts reads its own run row
-- directly (select id from case_pipeline_runs), so the case owner — or
-- whoever effective_owner_id() resolves them to, mirroring AuthContext's
-- Site Data Coordinator handling — may read their case's runs. Everything
-- else touching this table goes through SECURITY DEFINER RPCs
-- (commit_case_edits, start_*, retry_case_run, get_case_run_state,
-- expire_all_stale_runs, create_case_with_initial_run) and the pipeline_*
-- functions above, all of which run as their owner and are therefore
-- unaffected by RLS.

-- ---------------------------------------------------------------------------
-- 1. pipeline_* RPCs — service_role only
-- ---------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION public.pipeline_begin(UUID)
    FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pipeline_is_current(UUID)
    FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pipeline_mark_step(UUID, TEXT)
    FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pipeline_mark_anonymized(TEXT, TIMESTAMPTZ)
    FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pipeline_write_summary(UUID, TEXT, INTEGER, TEXT)
    FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pipeline_fail(UUID, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pipeline_finish_anonymize(TEXT, TIMESTAMPTZ, TEXT[])
    FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.pipeline_begin(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.pipeline_is_current(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.pipeline_mark_step(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.pipeline_mark_anonymized(TEXT, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.pipeline_write_summary(UUID, TEXT, INTEGER, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.pipeline_fail(UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.pipeline_finish_anonymize(TEXT, TIMESTAMPTZ, TEXT[]) TO service_role;

-- ---------------------------------------------------------------------------
-- 2. case_pipeline_runs — owner read
-- ---------------------------------------------------------------------------

ALTER TABLE public.case_pipeline_runs ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Case owner can read pipeline runs" ON public.case_pipeline_runs
    FOR SELECT USING (
        EXISTS (
            SELECT 1 FROM public.cases c
            WHERE c.id = case_pipeline_runs.case_id
              AND c.owner_id = (SELECT public.effective_owner_id())
        )
    );

-- Grants (REVOKE ALL FROM anon, authenticated / GRANT SELECT TO
-- authenticated / GRANT ALL TO service_role) are in
-- 20261015_redaction_tables_rls_grants.sql, folded in from the deferred
-- lock-down migration. `authenticated` keeps SELECT because of the policy
-- above; `anon` gets none — the browser only reads run rows while signed
-- in, and effective_owner_id() is not even callable by anon (20261003).
