-- Rollback for 20261201_issue68_case_state_machine.sql
--
-- Undoes every tightening that migration made:
--   * drops the transition trigger and its function,
--   * drops the computed `case_state` column (after rebuilding the view
--     without it -- the view selects it),
--   * drops the two CHECK constraints and restores the old DEFAULT
--     ('verified'),
--   * restores blanket UPDATE on `cases` for anon and authenticated,
--   * restores the pre-#68 `get_case_run_state()` body (no `case_state`),
--   * drops `expire_all_stale_runs()`.
--
-- It does NOT put back the old status values: nothing in the migration
-- rewrote data, so there is nothing to restore. It does re-open the door it
-- closed -- any client can write any status column directly again -- so
-- re-apply the migration as soon as the blocking path is fixed.
--
-- Note the view: dropping it loses the grants from
-- 20261010_p1_rpc_and_view_hardening.sql, and a new view picks up the
-- default privileges, so they are re-applied explicitly below.


-- 1. Trigger and function.
DROP TRIGGER IF EXISTS trg_cases_state_transition ON public.cases;
DROP FUNCTION IF EXISTS public.enforce_case_state_transition();


-- 2. The view, then the column, then the view as it was. CREATE OR REPLACE
--    can only ADD a column to a view, so the view has to go and come back
--    (and take its grant again with it).
DROP VIEW IF EXISTS public.cases_viewer_safe;

CREATE VIEW public.cases_viewer_safe
WITH (security_invoker = false)
AS
select
  c.id,
  c.owner_id,
  c.case_name,
  case when c.owner_id = auth.uid() then c.patient_name else null end as patient_name,
  c.patient_age,
  c.patient_sex,
  c.cancer_type,
  c.summary,
  c.treatment_plan,
  c.created_at,
  c.summary_status,
  c.request_id,
  c.report_status,
  c.ai_generated_summary,
  c.first_verified_at,
  c.summary_regeneration_count,
  c.archived_at,
  c.content_generation,
  c.summary_generation,
  c.verified_generation,
  c.verified_snapshot
from public.cases c;

-- A freshly created view takes the default privileges, so without these the
-- rollback would hand authenticated back INSERT/UPDATE/DELETE on
-- cases_viewer_safe and undo 20261010_p1_rpc_and_view_hardening.sql (which
-- is exactly what it did the first time). Same three lines, same order.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.cases_viewer_safe FROM anon, authenticated;
REVOKE SELECT ON public.cases_viewer_safe FROM anon;
GRANT  SELECT ON public.cases_viewer_safe TO authenticated;

comment on view public.cases_viewer_safe is
  'Read-only, column-redacted view of cases: patient_name is nulled unless the caller owns the case. Used by every app read path that may be reading a case the caller does not own (CasesContext.getCaseById/fetchCaseRow, MTBDetail''s shared-case list). Not a substitute for enabling RLS on cases -- see docs/DATABASE_SCHEMA.md.';

ALTER TABLE public.cases DROP COLUMN IF EXISTS case_state;


-- 3. Constraints and default.
ALTER TABLE public.cases DROP CONSTRAINT IF EXISTS cases_summary_status_check;
ALTER TABLE public.cases DROP CONSTRAINT IF EXISTS cases_report_status_check;
ALTER TABLE public.cases ALTER COLUMN summary_status SET DEFAULT 'verified';


-- 4. The grants the migration took away.
GRANT ALL ON TABLE public.cases TO anon;
GRANT ALL ON TABLE public.cases TO authenticated;


-- 5. get_case_run_state without case_state (body: 20261126_issue66_
--    reports_ready_no_uploads.sql, which was the live definition).
CREATE OR REPLACE FUNCTION public.get_case_run_state(p_case_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_case public.cases;
    v_run public.case_pipeline_runs;
    v_superseded INTEGER;
    v_is_owner BOOLEAN;
    v_is_viewer BOOLEAN;
BEGIN
    SELECT * INTO v_case FROM public.cases WHERE id = p_case_id;
    IF v_case.id IS NULL THEN
        RAISE EXCEPTION 'NOT_FOUND';
    END IF;

    v_is_owner := coalesce(v_case.owner_id = public.effective_owner_id(), false);
    v_is_viewer := v_is_owner
        OR EXISTS (SELECT 1 FROM public.mtb_cases mc
                   JOIN public.mtb_members mm ON mm.mtb_id = mc.mtb_id
                   WHERE mc.case_id = p_case_id AND mm.user_id = auth.uid())
        OR EXISTS (SELECT 1 FROM public.mtb_cases mc
                   JOIN public.mtbs m ON m.id = mc.mtb_id
                   WHERE mc.case_id = p_case_id
                     AND m.owner_id = public.effective_owner_id());
    IF NOT coalesce(v_is_viewer, false) THEN
        RAISE EXCEPTION 'NOT_FOUND';
    END IF;

    PERFORM public._expire_stale_runs(p_case_id);
    SELECT * INTO v_case FROM public.cases WHERE id = p_case_id;

    SELECT * INTO v_run FROM public.case_pipeline_runs
    WHERE case_id = p_case_id ORDER BY generation DESC LIMIT 1;

    SELECT count(*) INTO v_superseded FROM public.case_pipeline_runs
    WHERE case_id = p_case_id AND status = 'superseded'
      AND v_run.id IS NOT NULL AND finished_at >= v_run.created_at - interval '5 seconds';

    RETURN jsonb_build_object(
        'content_generation', v_case.content_generation,
        'summary_generation', v_case.summary_generation,
        'verified_generation', v_case.verified_generation,
        'summary_status', v_case.summary_status,
        'report_status', v_case.report_status,
        'reports_pending', v_run.id IS NOT NULL
            AND v_run.status IN ('pending', 'running')
            AND v_run.has_uploads AND NOT v_run.anonymize_done,
        'archived_at', v_case.archived_at,
        'run', CASE WHEN v_run.id IS NULL OR NOT v_is_owner THEN NULL ELSE to_jsonb(v_run) END,
        'replaced_runs', CASE WHEN v_is_owner THEN v_superseded ELSE 0 END
    );
END;
$$;


-- 6. The list-read reaper.
DROP FUNCTION IF EXISTS public.expire_all_stale_runs();
