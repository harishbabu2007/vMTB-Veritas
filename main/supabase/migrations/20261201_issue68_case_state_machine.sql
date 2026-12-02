-- Issue #68: make the case lifecycle an explicit state machine.
--
-- `cases.summary_status` was a free-text column anyone could write anything
-- into (table-level GRANT ALL to anon/authenticated/service_role, no CHECK),
-- its DEFAULT was 'verified' -- so an INSERT that forgot the column produced
-- a case that looked signed-off before anything ran -- and every screen
-- rebuilt "what state is this case in?" from raw columns plus its own rules.
-- The reported symptom: My Cases showing "In Progress" for a run that died
-- hours ago.
--
-- The full state table, event list, invariants and diagram live in
-- docs/CASE_AND_MTB_WORKFLOW.md ("Case lifecycle state machine"). This
-- migration enforces them:
--   1. CHECK constraints on both status columns + the DEFAULT fix.
--   2. `cases.case_state` -- one computed column, the only thing the UI reads:
--      processing | failed | needs_verification | verified.
--   3. A BEFORE UPDATE trigger: the transition table (`processing` cannot
--      reach `verified` -- only `unverified` and `failed` can), plus the
--      `verified => verified_generation = content_generation` invariant,
--      which is what actually protects a verification.
--   4. Table-level UPDATE on `cases` taken back from anon/authenticated and
--      re-granted only on the columns the browser actually writes (a
--      column-level REVOKE alone is a no-op against a table-level GRANT):
--      the client can no longer write a status directly. Every other writer
--      is a SECURITY DEFINER RPC, which runs as its owner and is still
--      checked by the trigger. The Lambdas use the ANON key, so the legacy
--      no-run_id path that wrote `summary_status` directly is now denied --
--      every caller passes a `run_id` today, so nothing is lost by that.
--   5. `get_case_run_state()` returns `case_state`, and
--      `expire_all_stale_runs()` piggy-backed on the cases-list read, so a
--      dead run stops reading as "processing" without waiting for someone to
--      open that case (no pg_cron in this project -- same reap-on-read trick
--      as #67).
--
-- Pre-flight (live data must already fit the CHECKs; the issue's production
-- query showed it does -- four values, two values, no odd rows):
--   SELECT summary_status, count(*) FROM public.cases GROUP BY 1;
--   SELECT report_status,   count(*) FROM public.cases GROUP BY 1;


-- ---------------------------------------------------------------------------
-- 1. CHECK constraints and the default that means "a run is going"
-- ---------------------------------------------------------------------------
ALTER TABLE public.cases
  ALTER COLUMN summary_status SET DEFAULT 'processing';

ALTER TABLE public.cases
  ADD CONSTRAINT cases_summary_status_check
  CHECK (summary_status IN ('processing', 'unverified', 'verified', 'failed'));

ALTER TABLE public.cases
  ADD CONSTRAINT cases_report_status_check
  CHECK (report_status IS NULL OR report_status IN ('not_ready', 'verified'));


-- ---------------------------------------------------------------------------
-- 2. The one computed state the UI reads
--     Stored (GENERATED ALWAYS ... STORED) rather than computed in each read:
--     the list query reads `cases` directly over PostgREST, which cannot
--     project expressions, and a stored column keeps every read path -- list,
--     cases_viewer_safe, get_case_run_state's rowtype variable -- on the same
--     value with no extra round trip. `unverified` reads as
--     `needs_verification`: that is what it means to the owner, and it stops
--     screens matching on the raw word. Archived is deliberately NOT folded
--     in: archived_at is a separate flag, any state can be archived, and the
--     UI already filters on it.
-- ---------------------------------------------------------------------------
ALTER TABLE public.cases
  ADD COLUMN case_state TEXT
  GENERATED ALWAYS AS (
    CASE
      WHEN summary_status = 'processing'  THEN 'processing'
      WHEN summary_status = 'failed'      THEN 'failed'
      WHEN summary_status = 'unverified'  THEN 'needs_verification'
      ELSE 'verified'
    END
  ) STORED;

COMMENT ON COLUMN public.cases.case_state IS
  'Computed case lifecycle state (issue #68): processing | failed | needs_verification | verified. Derived from summary_status only; archived_at stays a separate flag. The single thing UI status badges read -- see docs/CASE_AND_MTB_WORKFLOW.md, "Case lifecycle state machine".';


-- ---------------------------------------------------------------------------
-- 3. Transition table, enforced on every write path
--     A trigger rather than per-RPC guards: it covers any direct table write
--     too, not just the RPCs we know about. (The legacy no-run_id Lambda is
--     stopped one layer earlier, by the grant in section 4.)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_case_state_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_ok BOOLEAN;
BEGIN
    -- Only a change of state is a transition; every other UPDATE (archived_at,
    -- summary text, patient details ...) passes straight through.
    IF NEW.summary_status IS NOT DISTINCT FROM OLD.summary_status THEN
        RETURN NEW;
    END IF;

    -- docs/CASE_AND_MTB_WORKFLOW.md, "transition table":
    --   processing -> unverified | failed
    --   unverified -> processing | verified | failed
    --   verified   -> processing | unverified | failed
    --   failed     -> processing | unverified | verified
    -- The one gap closed: `processing` cannot reach `verified`. Everything
    -- else is what the RPCs actually do -- `failed -> verified` is included
    -- because save_case_summary_edit(p_verify) makes that hop straight from
    -- a failed case (Save & Verify on a failed run), and blocking it broke
    -- that button without protecting anything: the invariant below still
    -- applies to every route into `verified`.
    v_ok :=
        (OLD.summary_status = 'processing' AND NEW.summary_status IN ('unverified', 'failed'))
     OR (OLD.summary_status = 'unverified' AND NEW.summary_status IN ('processing', 'verified', 'failed'))
     OR (OLD.summary_status = 'verified'   AND NEW.summary_status IN ('processing', 'unverified', 'failed'))
     OR (OLD.summary_status = 'failed'     AND NEW.summary_status IN ('processing', 'unverified', 'verified'));

    IF NOT coalesce(v_ok, false) THEN
        RAISE EXCEPTION 'ILLEGAL_STATE_TRANSITION: % -> %', OLD.summary_status, NEW.summary_status
            USING ERRCODE = '23514',
                  HINT = 'See docs/CASE_AND_MTB_WORKFLOW.md, "Case lifecycle state machine".';
    END IF;

    -- Invariant: a verified case is verified at the generation it shows.
    -- verify_case_summary and save_case_summary_edit(p_verify) both write
    -- verified_generation = content_generation; nothing else may claim
    -- `verified`. This, not the transition table, is what guards
    -- `failed -> verified`.
    IF NEW.summary_status = 'verified'
       AND NEW.verified_generation IS DISTINCT FROM NEW.content_generation THEN
        RAISE EXCEPTION 'VERIFIED_AT_WRONG_GENERATION: verified_generation % <> content_generation %',
            NEW.verified_generation, NEW.content_generation
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.enforce_case_state_transition() IS
    'BEFORE UPDATE trigger on cases: rejects transitions outside the documented state machine (processing -> verified, unknown values) and enforces verified => verified_generation = content_generation on every route into verified. Issue #68.';

DROP TRIGGER IF EXISTS trg_cases_state_transition ON public.cases;
CREATE TRIGGER trg_cases_state_transition
  BEFORE UPDATE ON public.cases
  FOR EACH ROW EXECUTE FUNCTION public.enforce_case_state_transition();


-- ---------------------------------------------------------------------------
-- 4. The browser can no longer write a status itself
--     Table-level GRANT ALL (20260801155807_remote_schema.sql) implied UPDATE
--     on every column, and -- per the GRANT docs -- a column-level REVOKE
--     cannot take that back ("if a role has been granted privileges on a
--     table, then revoking the same privileges from individual columns will
--     have no effect"). So: revoke UPDATE on the table, then hand back the
--     only columns the client legitimately writes (CasesContext.updateCase
--     and unarchiveCase). Everything else -- the two statuses, generations,
--     verified_snapshot, first_verified_at -- is RPC territory.
--
--     The SECURITY DEFINER RPCs run as their owner, so they are unaffected
--     and still go through the trigger above. service_role keeps its grant.
--     The Lambdas, though, authenticate with the ANON key, so the legacy
--     no-run_id path that wrote summary_status straight to `unverified` now
--     gets permission denied. That is intended: every caller passes a
--     `run_id` today, and it was the one write into the lifecycle that
--     skipped the generation checks.
-- ---------------------------------------------------------------------------
REVOKE UPDATE ON public.cases FROM anon, authenticated;

GRANT UPDATE (case_name, patient_name, patient_age, patient_sex,
              cancer_type, summary, treatment_plan, archived_at)
    ON public.cases TO authenticated;


-- ---------------------------------------------------------------------------
-- 5. get_case_run_state(): same body as 20261126_issue66_reports_ready_no_uploads.sql
--     (the live definition) plus the computed `case_state`.
-- ---------------------------------------------------------------------------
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

    -- How many earlier runs the latest one replaced mid-flight (for "your
    -- newer changes replace the update in progress").
    SELECT count(*) INTO v_superseded FROM public.case_pipeline_runs
    WHERE case_id = p_case_id AND status = 'superseded'
      AND v_run.id IS NOT NULL AND finished_at >= v_run.created_at - interval '5 seconds';

    RETURN jsonb_build_object(
        'content_generation', v_case.content_generation,
        'summary_generation', v_case.summary_generation,
        'verified_generation', v_case.verified_generation,
        'summary_status', v_case.summary_status,
        -- The one computed state every screen reads (issue #68).
        'case_state', v_case.case_state,
        'report_status', v_case.report_status,
        -- Reports are pending exactly when the latest run still owes an
        -- anonymize step. Computed, not stored: a notes-only case has no
        -- pending step (issue #66). Returned top-level, so members see it
        -- too -- unlike the run row below.
        'reports_pending', v_run.id IS NOT NULL
            AND v_run.status IN ('pending', 'running')
            AND v_run.has_uploads AND NOT v_run.anonymize_done,
        'archived_at', v_case.archived_at,
        'run', CASE WHEN v_run.id IS NULL OR NOT v_is_owner THEN NULL ELSE to_jsonb(v_run) END,
        'replaced_runs', CASE WHEN v_is_owner THEN v_superseded ELSE 0 END
    );
END;
$$;


-- ---------------------------------------------------------------------------
-- 6. cases_viewer_safe: carry the computed state for the reads that go
--     through the view (fetchCaseRow, MTBDetail's shared-case list).
--     Appended last so CREATE OR REPLACE keeps the existing column order.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.cases_viewer_safe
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
  c.verified_snapshot,
  c.case_state
from public.cases c;


-- ---------------------------------------------------------------------------
-- 7. Reap dead runs on the list read
--     There is no scheduler (pg_cron is not enabled in this project), so a
--     run whose worker died kept `summary_status = 'processing'` until
--     somebody opened that case -- My Cases then showed "In Progress" for a
--     run that was never coming back. Same reap-on-read pattern as #67: the
--     cases-list read calls this first.
--
--     The age cutoffs are deliberately NOT repeated here -- this hands every
--     live run to _expire_stale_runs() and lets that function decide, so the
--     two can never drift apart.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.expire_all_stale_runs()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_case_id UUID;
    v_count INTEGER := 0;
BEGIN
    FOR v_case_id IN
        SELECT DISTINCT case_id FROM public.case_pipeline_runs
        WHERE status IN ('pending', 'running')
    LOOP
        PERFORM public._expire_stale_runs(v_case_id);
        v_count := v_count + 1;
    END LOOP;
    RETURN v_count;
END;
$$;

COMMENT ON FUNCTION public.expire_all_stale_runs() IS
    'Hands every pending/running run to _expire_stale_runs(), which applies the age cutoffs and marks the affected cases failed. Called by the cases-list read: there is no scheduler, so dead runs are reaped on read. Issue #68.';

REVOKE ALL ON FUNCTION public.expire_all_stale_runs() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expire_all_stale_runs() TO authenticated, service_role;
