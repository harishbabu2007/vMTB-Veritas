-- Scenario tests for 20261201_issue68_case_state_machine.sql (CHECKs, the
-- computed `case_state`, the transition trigger, the UPDATE grants, and the
-- list-read reaper), run against a database without leaving any trace: the
-- migration and this block run inside one transaction, and the block ends by
-- raising TEST_RESULTS <json>, which aborts it -- seeing that ERROR (with no
-- assertion failure before it) is a PASS; any other error is a failure.
-- Every check below is an ASSERT, so a wrong answer aborts before the raise.
--
-- LOCAL STACK ONLY, never `--linked`: the migration does an ALTER TABLE that
-- rewrites `cases` under an exclusive lock, and that lock is held for the
-- whole transaction even though it rolls back.
--
--   supabase start            (once)
--   { echo "BEGIN;"; cat ../migrations/20261201_issue68_case_state_machine.sql; \
--     cat case_state_machine_test.sql; echo "ROLLBACK;"; } > /tmp/run.sql
--   supabase db query -f /tmp/run.sql
--
-- (Once the migration is applied, run just "BEGIN;" + this file + "ROLLBACK;")
--
-- Needs a Supabase-shaped database: `auth.uid()`, the `request.jwt.claims`
-- setting and the `anon`/`authenticated` roles are all used below. The case
-- row is rolled back with everything else.
--
-- The headline assertion is T2: `processing -> verified` -- the transition the
-- trigger is there to stop -- is rejected by the database, not by a caller
-- remembering to check.
DO $test$
DECLARE
    res jsonb := '{}'::jsonb;
    owner CONSTANT uuid := '9edb105e-6319-4cb1-a200-ec517144716f';
    cid uuid := gen_random_uuid();
    err text := '';
    r jsonb;
BEGIN
    PERFORM set_config('request.jwt.claims',
                       json_build_object('sub', owner, 'role', 'authenticated')::text, true);

    -- T1 a case inserted without a status starts where the default says:
    -- a run is going, not "verified". The computed state follows it.
    INSERT INTO public.cases (id, owner_id, case_name, cancer_type, request_id)
    VALUES (cid, owner, 'issue68-state-machine', 'Test', 'issue68-req');
    ASSERT (SELECT summary_status FROM public.cases WHERE id = cid) = 'processing',
        format('T1 default summary_status=%s',
               (SELECT summary_status FROM public.cases WHERE id = cid));
    ASSERT (SELECT case_state FROM public.cases WHERE id = cid) = 'processing',
        format('T1 case_state=%s', (SELECT case_state FROM public.cases WHERE id = cid));

    -- T2 the transition the trigger exists for: processing -> verified is
    --    rejected. Verification has to pass through `unverified` (or come
    --    from `failed`), never straight out of a run in flight.
    BEGIN
        UPDATE public.cases SET summary_status = 'verified' WHERE id = cid;
        err := 'accepted';
    EXCEPTION WHEN check_violation THEN err := SQLERRM; END;
    ASSERT err LIKE 'ILLEGAL_STATE_TRANSITION: processing -> verified%',
        format('T2 processing->verified: %s', err);
    ASSERT (SELECT summary_status FROM public.cases WHERE id = cid) = 'processing',
        'T2 row must be untouched after the rejected transition';
    err := '';

    -- T3 failed -> verified is legal: save_case_summary_edit(p_verify) does
    --    exactly that from a failed case (Save & Verify on a failed run), and
    --    blocking it broke the button without protecting anything. The
    --    generation invariant in T5 is what guards this hop.
    UPDATE public.cases SET summary_status = 'failed' WHERE id = cid;
    UPDATE public.cases SET summary_status = 'verified',
                            verified_generation = content_generation WHERE id = cid;
    ASSERT (SELECT case_state FROM public.cases WHERE id = cid) = 'verified',
        'T3 failed -> verified at the matching generation must succeed';

    -- T4 every transition the RPCs actually make is still allowed.
    UPDATE public.cases SET summary_status = 'unverified' WHERE id = cid;   -- verified -> unverified
    UPDATE public.cases SET summary_status = 'processing' WHERE id = cid;   -- unverified -> processing
    UPDATE public.cases SET summary_status = 'unverified' WHERE id = cid;
    UPDATE public.cases SET summary_status = 'failed' WHERE id = cid;       -- unverified -> failed
    UPDATE public.cases SET summary_status = 'processing' WHERE id = cid;   -- failed -> processing (retry)
    UPDATE public.cases SET summary_status = 'failed' WHERE id = cid;
    UPDATE public.cases SET summary_status = 'unverified' WHERE id = cid;   -- failed -> unverified
    ASSERT (SELECT summary_status FROM public.cases WHERE id = cid) = 'unverified',
        'T4 legal transitions must all go through';

    -- T5 `verified` is only reachable with the generation it claims to have
    --    verified -- including the failed -> verified hop above.
    UPDATE public.cases SET content_generation = 5, summary_generation = 5,
                            verified_generation = NULL WHERE id = cid;
    BEGIN
        UPDATE public.cases SET summary_status = 'verified' WHERE id = cid;
        err := 'accepted';
    EXCEPTION WHEN check_violation THEN err := SQLERRM; END;
    ASSERT err LIKE 'VERIFIED_AT_WRONG_GENERATION%',
        format('T5 verified at the wrong generation: %s', err);
    err := '';
    UPDATE public.cases SET summary_status = 'verified', verified_generation = 5 WHERE id = cid;
    ASSERT (SELECT case_state FROM public.cases WHERE id = cid) = 'verified',
        'T5 unverified -> verified at the matching generation must succeed';

    -- T6 a verified case can still be re-opened (an edit, a failed
    --    regeneration) -- `archived_at` is a separate flag, not a state.
    UPDATE public.cases SET summary_status = 'processing' WHERE id = cid;   -- verified -> processing
    UPDATE public.cases SET summary_status = 'unverified' WHERE id = cid;  -- processing -> unverified
    UPDATE public.cases SET summary_status = 'verified', verified_generation = 5 WHERE id = cid;
    UPDATE public.cases SET summary_status = 'failed' WHERE id = cid;       -- verified -> failed
    UPDATE public.cases SET archived_at = now() WHERE id = cid;
    ASSERT (SELECT case_state FROM public.cases WHERE id = cid) = 'failed'
       AND (SELECT archived_at FROM public.cases WHERE id = cid) IS NOT NULL,
        'T6 archiving must not change the computed state';

    -- T7 both columns are CHECK-constrained. The transition trigger runs
    --    before the CHECK on UPDATE (it rejects an unknown value with
    --    ILLEGAL_STATE_TRANSITION first), so the summary_status CHECK is
    --    asserted on INSERT, where no trigger applies.
    BEGIN
        INSERT INTO public.cases (id, owner_id, case_name, cancer_type, summary_status)
        VALUES (gen_random_uuid(), owner, 'issue68-bad-value', 'Test', 'archived');
        err := 'accepted';
    EXCEPTION WHEN check_violation THEN err := SQLERRM; END;
    ASSERT err LIKE '%cases_summary_status_check%', format('T7 summary_status: %s', err);
    err := '';
    BEGIN
        UPDATE public.cases SET report_status = 'half_ready' WHERE id = cid;
        err := 'accepted';
    EXCEPTION WHEN check_violation THEN err := SQLERRM; END;
    ASSERT err LIKE '%cases_report_status_check%', format('T7 report_status: %s', err);
    err := '';
    UPDATE public.cases SET summary_status = 'processing', report_status = NULL WHERE id = cid;

    -- T8 get_case_run_state hands the UI the computed state alongside the raw
    --    columns it already returns.
    r := public.get_case_run_state(cid);
    ASSERT r->>'case_state' = 'processing',
        format('T8 case_state=%s', r->>'case_state');
    ASSERT r->>'summary_status' = 'processing', 'T8 summary_status must still be returned';

    -- T9 the list-read reaper: a run whose worker died stops reading as
    --    "processing" without anyone opening the case. The run takes the
    --    case's current generation, which is what _expire_stale_runs matches
    --    on when it flips the case.
    INSERT INTO public.case_pipeline_runs (id, case_id, generation, kind, status, created_at, updated_at)
    SELECT gen_random_uuid(), c.id, c.content_generation, 'initial', 'pending',
           now() - interval '5 minutes', now() - interval '5 minutes'
    FROM public.cases c WHERE c.id = cid;
    PERFORM public.expire_all_stale_runs();
    ASSERT (SELECT status FROM public.case_pipeline_runs WHERE case_id = cid) = 'failed',
        'T9 the stale run must be failed';
    ASSERT (SELECT summary_status FROM public.cases WHERE id = cid) = 'failed',
        'T9 the case must be failed';
    ASSERT (SELECT case_state FROM public.cases WHERE id = cid) = 'failed',
        'T9 case_state must read failed, not processing';

    -- T10 a signed-in client cannot write a status column directly: UPDATE on
    --     `cases` is granted only on the columns the browser writes.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        BEGIN
            SET LOCAL ROLE authenticated;
            UPDATE public.cases SET summary_status = 'verified' WHERE id = cid;
            err := 'accepted';
        EXCEPTION WHEN insufficient_privilege THEN err := 'denied'; END;
        RESET ROLE;
        ASSERT err = 'denied', format('T10 direct status write: %s', err);
        err := '';

        -- ... but the columns it does write still work.
        BEGIN
            SET LOCAL ROLE authenticated;
            UPDATE public.cases SET case_name = 'renamed by client' WHERE id = cid;
            err := 'ok';
        EXCEPTION WHEN OTHERS THEN err := SQLERRM; END;
        RESET ROLE;
        ASSERT err = 'ok', format('T10 case_name write: %s', err);
    END IF;

    RAISE EXCEPTION 'TEST_RESULTS %', res;
END;
$test$;
