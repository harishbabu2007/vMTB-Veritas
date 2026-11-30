-- Issue #65: case creation is one server-side transaction.
--
-- Creating a case used to be a chain of separate browser requests: insert the
-- `cases` row, insert `case_documents`/`case_questions`/`mtb_cases`, insert
-- the explanation, then `start_initial_run`, then trigger the Lambdas. The
-- browser navigated away after the first insert, and every step after it ran
-- in a closure that could be lost (tab closed, network drop, RPC error). When
-- the chain stopped partway the case was left in a state nothing names and
-- nothing escapes: `summary_status = 'processing'`, `content_generation = 0`,
-- no `case_pipeline_runs` row -- so the stale-run timeout had no run to act
-- on, and Retry was never offered because `retry_case_run` requires a failed
-- run. The owner saw "In Progress" forever (this happened in production).
--
-- This RPC does the whole write side of creation in ONE Postgres
-- transaction: the `cases` row, its `case_documents`, `case_questions`,
-- `mtb_cases` shares, the case explanation, and the initial `pending`
-- `case_pipeline_runs` row (generation 1, exactly as `start_initial_run`
-- writes it). All-or-nothing: if anything fails, nothing is written, so a
-- failed creation leaves no half-made case to duplicate on retry.
--
-- Every case is therefore born with a run. If the browser then fails to
-- trigger the pipeline (or the tab closes), the run sits `pending` and
-- `_expire_stale_runs` turns it into `failed / NOT_STARTED` after 2 minutes,
-- which the owner sees as "Processing didn't start" with a Retry -- the
-- designed recovery path, no new state required.
--
-- Ownership is decided server-side via `effective_owner_id()` (a Site Data
-- Coordinator's case belongs to the clinician they act for), never read from
-- a client-supplied `owner_id`. `patient_name` still comes only from the
-- owner's form; no Lambda writes or extracts it (unchanged).
--
-- The browser triggers the run *after* this returns, via `startRun(run_id)`.
-- This RPC deliberately does not call any AWS/GCP service: it only writes.
--
-- Idempotent on `p_session_id`: a repeat call with the same session id
-- returns the already-created run (duplicate: true) instead of a second case.
--
-- Rollback: DROP FUNCTION public.create_case_with_initial_run(
--   TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT[], UUID[], TEXT, UUID);

CREATE OR REPLACE FUNCTION public.create_case_with_initial_run(
    p_case_name TEXT,
    p_cancer_type TEXT,
    p_patient_name TEXT DEFAULT NULL,
    p_patient_age INTEGER DEFAULT NULL,
    p_patient_sex TEXT DEFAULT NULL,
    p_summary TEXT DEFAULT NULL,
    p_request_id TEXT DEFAULT NULL,
    p_documents JSONB DEFAULT '[]'::jsonb,      -- [{type,file_name,size,storage_path}]
    p_questions TEXT[] DEFAULT '{}',
    p_mtb_ids UUID[] DEFAULT '{}',
    p_case_explanation TEXT DEFAULT NULL,        -- case_additional_documents, plain text
    p_session_id UUID DEFAULT NULL               -- the initial run's id (client-generated)
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_owner UUID;
    v_case public.cases;
    v_run public.case_pipeline_runs;
    v_files TEXT[];
    v_doc JSONB;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'NOT_AUTHENTICATED' USING ERRCODE = '28000';
    END IF;
    IF p_session_id IS NULL THEN
        RAISE EXCEPTION 'SESSION_REQUIRED';
    END IF;
    IF btrim(coalesce(p_case_name, '')) = '' THEN
        RAISE EXCEPTION 'CASE_NAME_REQUIRED';
    END IF;

    -- Idempotent resubmit: the run exists, so its case does too. Return what
    -- was already created rather than a second case.
    SELECT * INTO v_run FROM public.case_pipeline_runs WHERE id = p_session_id;
    IF v_run.id IS NOT NULL THEN
        SELECT * INTO v_case FROM public.cases WHERE id = v_run.case_id;
        RETURN jsonb_build_object(
            'case', to_jsonb(v_case),
            'run', public._run_json(v_run, true)
        );
    END IF;

    -- Server-side ownership, mirroring CasesContext (userId =
    -- effectiveOwnerId): for a coordinator this is the linked clinician.
    v_owner := public.effective_owner_id();
    IF v_owner IS NULL THEN
        RAISE EXCEPTION 'NOT_AUTHENTICATED' USING ERRCODE = '28000';
    END IF;

    INSERT INTO public.cases (
        owner_id, case_name, patient_name, patient_age, patient_sex,
        cancer_type, summary, summary_status, request_id
    ) VALUES (
        v_owner, btrim(p_case_name), p_patient_name, p_patient_age, p_patient_sex,
        p_cancer_type, p_summary, 'processing', p_request_id
    )
    RETURNING * INTO v_case;

    -- Documents. document_name is filled by the case_documents_set_document_name
    -- trigger; added_generation is set on every row by the update below.
    FOR v_doc IN SELECT * FROM jsonb_array_elements(coalesce(p_documents, '[]'::jsonb))
    LOOP
        INSERT INTO public.case_documents (case_id, type, file_name, size, storage_path)
        VALUES (
            v_case.id,
            v_doc->>'type',
            v_doc->>'file_name',
            v_doc->>'size',
            coalesce(v_doc->>'storage_path', '')
        );
    END LOOP;

    -- Questions. case_questions has a restrictive "SDC cannot add questions"
    -- RLS policy; SECURITY DEFINER skips RLS, so enforce it here -- same
    -- pattern as the mtb_expert check below.
    IF cardinality(coalesce(p_questions, '{}')) > 0 THEN
        IF EXISTS (
            SELECT 1 FROM public.profiles
            WHERE id = auth.uid() AND role = 'site_data_coordinator'
        ) THEN
            RAISE EXCEPTION 'NOT_ALLOWED' USING ERRCODE = '42501';
        END IF;
        INSERT INTO public.case_questions (case_id, question_text)
        SELECT v_case.id, t.q FROM unnest(p_questions) AS t(q);
    END IF;

    -- MTB shares. Same (wide-open) semantics as the RLS policies this replaces
    -- -- any signed-in user may add their own case to an MTB -- with the
    -- restrictive mtb_expert block kept, and only rows whose MTB exists.
    IF cardinality(coalesce(p_mtb_ids, '{}')) > 0 THEN
        IF EXISTS (
            SELECT 1 FROM public.profiles
            WHERE id = auth.uid() AND role = 'mtb_expert'
        ) THEN
            RAISE EXCEPTION 'NOT_ALLOWED' USING ERRCODE = '42501';
        END IF;
        INSERT INTO public.mtb_cases (case_id, mtb_id)
        SELECT v_case.id, t.mtb_id
        FROM unnest(p_mtb_ids) AS t(mtb_id)
        WHERE EXISTS (SELECT 1 FROM public.mtbs mt WHERE mt.id = t.mtb_id);
    END IF;

    -- The case explanation, same title the old background insert used.
    IF p_case_explanation IS NOT NULL AND btrim(p_case_explanation) <> '' THEN
        INSERT INTO public.case_additional_documents (case_id, document_title, document_data)
        VALUES (v_case.id, 'Case Explanation', p_case_explanation);
    END IF;

    -- The initial run, field-for-field as start_initial_run writes it, but in
    -- THIS transaction: the case can no longer exist without a run.
    SELECT coalesce(array_agg(file_name), '{}') INTO v_files
    FROM public.case_documents WHERE case_id = v_case.id AND deleted_at IS NULL;

    INSERT INTO public.case_pipeline_runs (
        id, case_id, generation, kind, status, has_uploads, upload_files,
        materialize_done, anonymize_done, summary_done, documents_added, created_by)
    VALUES (
        p_session_id, v_case.id, 1, 'initial', 'pending', cardinality(v_files) > 0, v_files,
        true, cardinality(v_files) = 0, false, cardinality(v_files), auth.uid())
    RETURNING * INTO v_run;

    UPDATE public.case_documents SET added_generation = 1 WHERE case_id = v_case.id;
    UPDATE public.cases
    SET content_generation = 1, summary_status = 'processing',
        report_status = CASE WHEN cardinality(v_files) > 0 THEN 'not_ready' ELSE 'verified' END
    WHERE id = v_case.id
    RETURNING * INTO v_case;

    RETURN jsonb_build_object(
        'case', to_jsonb(v_case),
        'run', public._run_json(v_run, false)
    );
END;
$$;

COMMENT ON FUNCTION public.create_case_with_initial_run(TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT[], UUID[], TEXT, UUID) IS
    'Creates a case and its initial pending pipeline run in one transaction (issue #65): cases, case_documents, case_questions, mtb_cases shares, the case explanation and the generation-1 run are all-or-nothing, so an interrupted creation can never leave a case with no run. Owner comes from effective_owner_id(); idempotent on p_session_id. Returns {case, run}.';

-- Signed-in callers only; a bare GRANT would leave the default PUBLIC execute
-- grant in place (same pattern as 20261003_case_name_server_side.sql).
REVOKE ALL ON FUNCTION public.create_case_with_initial_run(TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT[], UUID[], TEXT, UUID)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_case_with_initial_run(TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT[], UUID[], TEXT, UUID)
    TO authenticated;
