-- Issue #65, step 4: one-off repair for cases already stuck in the unnamed
-- state -- `summary_status = 'processing'` with nothing processing them.
--
-- The live example: a case created 2026-09-29 whose creation chain was
-- interrupted after the `cases` row landed. It has documents but no
-- `case_pipeline_runs` row and `content_generation = 0`, so the owner has
-- seen "In Progress" forever: `_expire_stale_runs` only acts on runs (there
-- is none), and `retry_case_run` raises NOTHING_TO_RETRY unless the latest
-- run failed. Nothing else ever touched the case.
--
-- What this does, per the issue:
--   * for every case matching the stuck query with NO runs at all: insert a
--     generation-1 `initial` run with `status = 'failed'`,
--     `error_code = 'NOT_STARTED'` ("Processing didn't start."), its
--     `has_uploads`/`upload_files` derived from the live `case_documents`,
--     `materialize_done = true` -- exactly the run `_expire_stale_runs` would
--     have produced had the run existed; then set
--     `case_documents.added_generation = 1`, `cases.content_generation = 1`
--     and `summary_status = 'failed'`. Retry then works: the latest run is
--     failed and its generation equals `content_generation`.
--   * for any other case still matching the query (a non-active run exists
--     but the case still claims `processing`): just set
--     `summary_status = 'failed'`, so it stops claiming progress. Its own
--     failed run, if any, already offers Retry.
--
-- NO PIPELINE IS RE-TRIGGERED. Recovery is deliberately an explicit owner
-- action: the owner sees "Processing didn't start" + Retry and decides.
--
-- Apply after review, during a quiet period: the old (pre-fix) frontend
-- creates a case first and calls start_initial_run seconds later, so a case
-- mid-creation could match the query while it is still in flight. The fix
-- frontend (atomic create_case_with_initial_run) cannot produce this state.
--
-- Verify (must return 0 rows afterwards):
--   select c.id, c.created_at, c.content_generation, c.summary_status
--   from cases c
--   where c.archived_at is null
--     and c.summary_status = 'processing'
--     and not exists (
--       select 1 from case_pipeline_runs r
--       where r.case_id = c.id and r.status in ('pending', 'running'));
--
-- Rollback: not scripted -- the inserted runs are inert (already terminal)
-- and restoring summary_status = 'processing' would recreate the bug.

DO $$
DECLARE
    v_case RECORD;
    v_files TEXT[];
    v_gen BIGINT;
    v_repaired_no_run INTEGER := 0;
    v_repaired_status_only INTEGER := 0;
BEGIN
    -- 1. The documented state: processing, generation 0, no run at all.
    FOR v_case IN
        SELECT c.id, c.owner_id, c.content_generation
        FROM public.cases c
        WHERE c.archived_at IS NULL
          AND c.summary_status = 'processing'
          AND c.content_generation = 0
          AND NOT EXISTS (
              SELECT 1 FROM public.case_pipeline_runs r WHERE r.case_id = c.id
          )
        ORDER BY c.created_at
    LOOP
        SELECT coalesce(array_agg(file_name), '{}') INTO v_files
        FROM public.case_documents
        WHERE case_id = v_case.id AND deleted_at IS NULL;

        v_gen := 1; -- the stuck case's generation; retry requires run.generation = content_generation

        INSERT INTO public.case_pipeline_runs (
            id, case_id, generation, kind, status, has_uploads, upload_files,
            materialize_done, anonymize_done, summary_done, documents_added,
            error_code, error, created_by, created_at, updated_at, finished_at)
        VALUES (
            gen_random_uuid(), v_case.id, v_gen, 'initial', 'failed',
            cardinality(v_files) > 0, v_files,
            true, cardinality(v_files) = 0, false, cardinality(v_files),
            'NOT_STARTED', 'Processing didn''t start.',
            v_case.owner_id, now(), now(), now());

        UPDATE public.case_documents
        SET added_generation = v_gen
        WHERE case_id = v_case.id;

        UPDATE public.cases
        SET content_generation = v_gen,
            summary_status = 'failed',
            report_status = CASE WHEN cardinality(v_files) > 0 THEN 'not_ready' ELSE report_status END
        WHERE id = v_case.id;

        v_repaired_no_run := v_repaired_no_run + 1;
    END LOOP;

    -- 2. Anything else still matching the stuck query (a run exists but none
    --    is active, yet the case claims processing): stop claiming progress.
    FOR v_case IN
        SELECT c.id
        FROM public.cases c
        WHERE c.archived_at IS NULL
          AND c.summary_status = 'processing'
          AND NOT EXISTS (
              SELECT 1 FROM public.case_pipeline_runs r
              WHERE r.case_id = c.id AND r.status IN ('pending', 'running')
          )
        ORDER BY c.created_at
    LOOP
        UPDATE public.cases
        SET summary_status = 'failed'
        WHERE id = v_case.id AND summary_status = 'processing';

        v_repaired_status_only := v_repaired_status_only + 1;
    END LOOP;

    RAISE NOTICE 'issue #65 repair: % case(s) given a NOT_STARTED failed run, % case(s) status-only',
        v_repaired_no_run, v_repaired_status_only;
END $$;
