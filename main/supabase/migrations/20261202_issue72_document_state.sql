-- Issue #72 — document state: enforce the duplicated flags, record
-- per-document anonymization state.
--
-- Three things happen here, in order:
--   1. repair + CHECK the duplicated removal flags (they agree in live data
--      today only because every writer happens to remember both halves);
--   2. add case_documents.anonymized_generation — "this document has an
--      anonymized PDF, as of this case generation" — queryable with SQL
--      instead of by parsing S3 key names;
--   3. stamp that column from the existing anonymize RPCs (never directly
--      from a Lambda), and fix the one commit_case_edits write path that
--      deactivated redactions without the required removed_at.
--
-- ---------------------------------------------------------------------------
-- PRE-FLIGHT — run these against the live database before applying, and
-- confirm each returns only the expected shapes. (Same discipline as
-- 20261201_issue68_case_state_machine.sql.)
--
--   SELECT is_active, removed_at IS NULL AS removed_at_null, count(*)
--   FROM public.case_document_redactions GROUP BY 1, 2;
--   -- expect only (true, true) and (false, false)
--   -- (false, true) rows are exactly what the repair UPDATE below fixes;
--   -- (true, false) rows would mean a removal stamp on a live redaction —
--   -- if any appear, STOP and investigate instead of applying.
--
--   SELECT (deleted_at IS NULL) = (deleted_generation IS NULL) AS paired, count(*)
--   FROM public.case_documents GROUP BY 1;
--   -- expect only paired = true. There is deliberately NO repair for this
--   -- one: a row with only half of the pair means the two writers really
--   -- did drift, and which value is right is a human decision. If any
--   -- unpaired row exists the ADD CONSTRAINT below fails and the whole
--   -- migration rolls back — that failure is the signal, not a nuisance.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- 1. Repair + enforce the duplicated removal flags
-- ---------------------------------------------------------------------------

-- Historical rows deactivated without a removal timestamp. Two write paths
-- did this (both now fixed below / in redaction_core.deactivate_all_redactions):
--   * commit_case_edits' re-upload path, which deactivated a removed
--     document's regions when the same name was added again;
--   * redaction_core.deactivate_all_redactions(), which clears the old
--     automated regions before a full reprocess.
-- The table's own comment (20260914_manual_redaction_editor.sql) always
-- described removal as is_active=false WITH removed_at stamped; the CHECK
-- below simply makes that description true.
UPDATE public.case_document_redactions
SET removed_at = now()
WHERE is_active = false
  AND removed_at IS NULL;

-- "Removed" was expressed three ways (is_active=false, removed_at set,
-- removed_generation set) with nothing keeping them consistent. This pins
-- the pair the whole codebase actually reads: a redaction is active exactly
-- when it has no removal timestamp.
ALTER TABLE public.case_document_redactions
    ADD CONSTRAINT case_document_redactions_active_removed_at_check
    CHECK (is_active = (removed_at IS NULL));

-- case_documents: deletion is recorded by two columns that every writer
-- sets together (commit_case_edits' removal branch and its legacy-row
-- fallback insert). Pre-flight above verifies legacy rows agree too.
ALTER TABLE public.case_documents
    ADD CONSTRAINT case_documents_deleted_pair_check
    CHECK ((deleted_at IS NULL) = (deleted_generation IS NULL));


-- ---------------------------------------------------------------------------
-- 2. Per-document anonymization state (was: only per-run, via
--    case_pipeline_runs.anonymize_done, or inferred by parsing S3 names)
-- ---------------------------------------------------------------------------

ALTER TABLE public.case_documents
    ADD COLUMN IF NOT EXISTS anonymized_generation BIGINT;

COMMENT ON COLUMN public.case_documents.anonymized_generation IS
    'Issue #72: case generation at which this document''s anonymized PDF (data/ANO_<name>.pdf) was last confirmed to exist. NULL = never anonymized (or a .txt document). Written only by the pipeline_* RPCs and this migration — never by a Lambda or the frontend. A document removed and re-added gets a fresh row, so it starts NULL again until the next anonymize pass publishes it.';

-- Backfill: rows that were live when their case's anonymize pass completed
-- (report_status = 'verified' means no upload run is still waiting) already
-- have their ANO_ PDF in storage. Best-effort and deliberately conservative:
--   * .txt documents are never anonymized — left NULL;
--   * rows in cases still not_ready/processing keep NULL until the next
--     pipeline_finish_anonymize pass stamps them;
--   * a legacy row whose PDF never actually materialised (the silent-
--     missing-document bug pipeline_finish_anonymize now guards against)
--     is also marked here — VMTB-GET-REPORTS still confirms every key
--     against storage before presigning, so this can't surface a dead URL;
--     it only means a SQL query may be optimistic about that one legacy row.
UPDATE public.case_documents d
SET anonymized_generation = c.content_generation
FROM public.cases c
WHERE d.case_id = c.id
  AND d.deleted_at IS NULL
  AND lower(d.file_name) NOT LIKE '%.txt'
  AND c.report_status = 'verified'
  AND d.anonymized_generation IS NULL;


-- ---------------------------------------------------------------------------
-- 3a. pipeline_finish_anonymize: also stamp the documents this pass
--     published. Body = 20260918_pipeline_finish_anonymize.sql plus the
--     UPDATE below; signature and grants unchanged.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.pipeline_finish_anonymize(
    p_request_id TEXT,
    p_started_at TIMESTAMPTZ,
    p_published TEXT[]   -- document names that now exist as ANO_<name>.pdf
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_case_id UUID;
    r RECORD;
    v_missing TEXT[];
    v_completed INTEGER := 0;
    v_failed INTEGER := 0;
BEGIN
    SELECT id INTO v_case_id FROM public.cases WHERE request_id = p_request_id;
    IF v_case_id IS NULL THEN
        RETURN jsonb_build_object('completed', 0, 'failed', 0);
    END IF;

    -- Issue #72: record per-document anonymization state. p_published is
    -- every ANO_*.pdf that exists under this request's data/ right now, so
    -- each live non-.txt document named in it is anonymized as of the
    -- case's current generation. Stamped even for a pass whose runs failed
    -- the missing-document check: the documents that DID come out are
    -- published, and the column says exactly that. This runs whether or not
    -- any run row needed completing (that's what backfills older cases on
    -- their next pass).
    UPDATE public.case_documents d
    SET anonymized_generation = c.content_generation
    FROM public.cases c
    WHERE d.case_id = c.id
      AND c.id = v_case_id
      AND d.deleted_at IS NULL
      AND lower(d.file_name) NOT LIKE '%.txt'
      AND d.document_name = ANY (coalesce(p_published, '{}'::text[]))
      AND d.anonymized_generation IS DISTINCT FROM c.content_generation;

    FOR r IN
        SELECT id, upload_files FROM public.case_pipeline_runs
        WHERE case_id = v_case_id AND has_uploads AND NOT anonymize_done
          AND status IN ('pending', 'running') AND created_at <= p_started_at
    LOOP
        SELECT coalesce(array_agg(DISTINCT public.document_key(f)), '{}') INTO v_missing
        FROM unnest(r.upload_files) f
        WHERE lower(f) NOT LIKE '%.txt'
          AND public.document_key(f) <> ALL (coalesce(p_published, '{}'))
          AND EXISTS (SELECT 1 FROM public.case_documents d
                      WHERE d.case_id = v_case_id AND d.document_name = public.document_key(f)
                        AND d.deleted_at IS NULL);

        IF cardinality(v_missing) > 0 THEN
            IF public.pipeline_fail(r.id, 'ANONYMIZE_INCOMPLETE',
                   'These documents couldn''t be processed: ' || array_to_string(v_missing, ', ') || '.') THEN
                v_failed := v_failed + 1;
            END IF;
        ELSE
            UPDATE public.case_pipeline_runs SET anonymize_done = true, updated_at = now() WHERE id = r.id;
            PERFORM public._complete_run_if_done(r.id);
            v_completed := v_completed + 1;
        END IF;
    END LOOP;

    -- Reports are ready once no upload run is still waiting to be anonymized.
    UPDATE public.cases
    SET report_status = 'verified'
    WHERE id = v_case_id
      AND NOT EXISTS (SELECT 1 FROM public.case_pipeline_runs
                      WHERE case_id = v_case_id AND has_uploads AND NOT anonymize_done
                        AND status IN ('pending', 'running'));

    RETURN jsonb_build_object('completed', v_completed, 'failed', v_failed);
END;
$$;


-- ---------------------------------------------------------------------------
-- 3b. pipeline_mark_anonymized: same stamping, without a published list —
--     this RPC means "anonymization finished for the request", so every
--     live non-.txt document is recorded. Body =
--     20260918_case_pipeline_runs.sql (lines 869-903) plus the UPDATE.
--     (No production caller today — VMTB-OCR2ANO-V2 reports through
--     pipeline_finish_anonymize — but it is a documented public RPC, so it
--     must keep the same guarantee.)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.pipeline_mark_anonymized(p_request_id TEXT, p_started_at TIMESTAMPTZ)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_case_id UUID;
    r RECORD;
BEGIN
    SELECT id INTO v_case_id FROM public.cases WHERE request_id = p_request_id;
    IF v_case_id IS NULL THEN
        RETURN;
    END IF;

    -- Issue #72: see pipeline_finish_anonymize above.
    UPDATE public.case_documents d
    SET anonymized_generation = c.content_generation
    FROM public.cases c
    WHERE d.case_id = c.id
      AND c.id = v_case_id
      AND d.deleted_at IS NULL
      AND lower(d.file_name) NOT LIKE '%.txt'
      AND d.anonymized_generation IS DISTINCT FROM c.content_generation;

    FOR r IN
        UPDATE public.case_pipeline_runs
        SET anonymize_done = true, updated_at = now()
        WHERE case_id = v_case_id AND has_uploads AND NOT anonymize_done
          AND status IN ('pending', 'running') AND created_at <= p_started_at
        RETURNING id
    LOOP
        PERFORM public._complete_run_if_done(r.id);
    END LOOP;

    -- Runs with no run record at all (cases created before this migration)
    -- keep the old behaviour.
    UPDATE public.cases
    SET report_status = 'verified'
    WHERE id = v_case_id
      AND NOT EXISTS (SELECT 1 FROM public.case_pipeline_runs
                      WHERE case_id = v_case_id AND has_uploads AND NOT anonymize_done
                        AND status IN ('pending', 'running'));
END;
$$;


-- ---------------------------------------------------------------------------
-- 3c. commit_case_edits: the one writer that violated the new redaction
--     CHECK — its re-upload path deactivated a removed document's regions
--     without stamping removed_at. Body = latest definition in
--     20261126_issue66_reports_ready_no_uploads.sql (which itself carries
--     the re-added-name and unchanged-notes follow-ups), plus removed_at
--     on that one UPDATE. Signature and grants unchanged.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.commit_case_edits(
    p_case_id UUID,
    p_session_id UUID,
    p_documents JSONB DEFAULT '[]'::jsonb,
    p_delete_files TEXT[] DEFAULT '{}',
    p_upload_files JSONB DEFAULT '[]'::jsonb,
    p_additional_data JSONB DEFAULT NULL,
    p_empty_action TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_case public.cases;
    v_existing public.case_pipeline_runs;
    v_run public.case_pipeline_runs;
    v_gen BIGINT;
    v_doc JSONB;
    v_change JSONB;
    v_name TEXT;
    v_file JSONB;
    v_count INTEGER;
    v_docs_changed INTEGER := 0;
    v_removed INTEGER := 0;
    v_added INTEGER := 0;
    v_remaining INTEGER;
    v_text TEXT;
    v_archive BOOLEAN := false;
    v_has_uploads BOOLEAN;
    v_upload_names TEXT[] := '{}';
    v_rows INTEGER;
    v_notes_changed BOOLEAN := false;
    v_old_title TEXT;
    v_old_text TEXT;
    v_carried TEXT[];
BEGIN
    SELECT * INTO v_existing FROM public.case_pipeline_runs WHERE id = p_session_id;
    IF v_existing.id IS NOT NULL THEN
        IF v_existing.case_id <> p_case_id THEN
            RAISE EXCEPTION 'INVALID_CHANGE';
        END IF;
        RETURN public._run_json(v_existing, true);
    END IF;

    v_case := public._lock_owned_case(p_case_id);

    -- Re-check under the lock: a concurrent retry of the same session may
    -- have committed while we waited.
    SELECT * INTO v_existing FROM public.case_pipeline_runs WHERE id = p_session_id;
    IF v_existing.id IS NOT NULL THEN
        RETURN public._run_json(v_existing, true);
    END IF;

    p_documents := coalesce(p_documents, '[]'::jsonb);
    p_delete_files := coalesce(p_delete_files, '{}');
    p_upload_files := coalesce(p_upload_files, '[]'::jsonb);
    v_has_uploads := jsonb_array_length(p_upload_files) > 0;

    IF jsonb_array_length(p_documents) = 0 AND cardinality(p_delete_files) = 0
       AND NOT v_has_uploads AND p_additional_data IS NULL THEN
        RAISE EXCEPTION 'NOTHING_TO_SAVE';
    END IF;

    v_gen := v_case.content_generation + 1;

    -- Removals first, so a document removed in this batch isn't also edited.
    FOREACH v_name IN ARRAY p_delete_files LOOP
        UPDATE public.case_documents
        SET deleted_at = now(), deleted_generation = v_gen, deleted_by = auth.uid()
        WHERE case_id = p_case_id
          AND document_name = public.document_key(v_name)
          AND deleted_at IS NULL;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        IF v_count = 0 THEN
            -- Legacy documents uploaded before registration existed have no
            -- row: record the removal anyway, so every reader excludes it.
            IF EXISTS (SELECT 1 FROM public.case_documents
                       WHERE case_id = p_case_id AND document_name = public.document_key(v_name)) THEN
                CONTINUE; -- already removed
            END IF;
            INSERT INTO public.case_documents (case_id, file_name, document_name, added_generation,
                                               deleted_at, deleted_generation, deleted_by)
            VALUES (p_case_id, regexp_replace(v_name, '^ANO_NNCMFAGSSS_[0-9]+_', ''),
                    public.document_key(v_name), 0, now(), v_gen, auth.uid());
        END IF;
        v_removed := v_removed + 1;
    END LOOP;

    -- Redaction changes.
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_documents) LOOP
        v_name := public.document_key(v_doc->>'document_filename');
        IF v_name IS NULL OR v_name = '' THEN
            RAISE EXCEPTION 'INVALID_CHANGE';
        END IF;
        CONTINUE WHEN v_name = ANY (SELECT public.document_key(f) FROM unnest(p_delete_files) f);

        -- Originals are retained once anonymization has finished for this
        -- document; without them there is nothing to redact against yet.
        IF NOT EXISTS (SELECT 1 FROM public.case_document_retention
                       WHERE case_id = p_case_id AND document_name = v_name) THEN
            RAISE EXCEPTION 'DOCUMENT_NOT_READY:%', v_name;
        END IF;

        v_count := 0;
        FOR v_change IN SELECT * FROM jsonb_array_elements(coalesce(v_doc->'changes', '[]'::jsonb)) LOOP
            IF v_change->>'action' = 'add' THEN
                IF (v_change->>'page_number')::int < 0
                   OR (v_change->'bbox'->>'x0')::numeric NOT BETWEEN 0 AND 1
                   OR (v_change->'bbox'->>'x1')::numeric NOT BETWEEN 0 AND 1
                   OR (v_change->'bbox'->>'y0')::numeric NOT BETWEEN 0 AND 1
                   OR (v_change->'bbox'->>'y1')::numeric NOT BETWEEN 0 AND 1
                   OR coalesce(v_change->>'style', 'whiteout') NOT IN ('blur', 'whiteout', 'blackout') THEN
                    RAISE EXCEPTION 'INVALID_CHANGE';
                END IF;
                -- The same box already active (a repeated save, a user redoing
                -- an edit they thought didn't take): don't stack duplicates.
                CONTINUE WHEN EXISTS (
                    SELECT 1 FROM public.case_document_redactions r
                    WHERE r.case_id = p_case_id AND r.document_name = v_name AND r.is_active
                      AND r.page_number = (v_change->>'page_number')::int
                      AND r.style = coalesce(v_change->>'style', 'whiteout')
                      AND abs((r.bbox->>'x0')::numeric - (v_change->'bbox'->>'x0')::numeric) < 0.002
                      AND abs((r.bbox->>'y0')::numeric - (v_change->'bbox'->>'y0')::numeric) < 0.002
                      AND abs((r.bbox->>'x1')::numeric - (v_change->'bbox'->>'x1')::numeric) < 0.002
                      AND abs((r.bbox->>'y1')::numeric - (v_change->'bbox'->>'y1')::numeric) < 0.002
                );
                INSERT INTO public.case_document_redactions (
                    case_id, request_id, document_name, page_number, bbox, category, confidence,
                    style, source, is_active, created_by, created_generation)
                VALUES (p_case_id, v_case.request_id, v_name, (v_change->>'page_number')::int,
                        v_change->'bbox', NULL, NULL, coalesce(v_change->>'style', 'whiteout'),
                        'manual', true, auth.uid(), v_gen);
                v_count := v_count + 1;
            ELSIF v_change->>'action' = 'remove' THEN
                UPDATE public.case_document_redactions
                SET is_active = false, removed_at = now(), removed_by = auth.uid(), removed_generation = v_gen
                WHERE id = (v_change->>'redaction_id')::uuid
                  AND case_id = p_case_id AND document_name = v_name AND is_active;
                GET DIAGNOSTICS v_rows = ROW_COUNT;
                v_count := v_count + v_rows;
            ELSE
                RAISE EXCEPTION 'INVALID_CHANGE';
            END IF;
        END LOOP;
        IF v_count > 0 THEN
            v_docs_changed := v_docs_changed + 1;
        END IF;
    END LOOP;

    -- Uploads (bytes already in S3).
    FOR v_file IN SELECT * FROM jsonb_array_elements(p_upload_files) LOOP
        v_name := public.document_key(v_file->>'file_name');
        IF EXISTS (SELECT 1 FROM public.case_documents
                   WHERE case_id = p_case_id AND document_name = v_name AND deleted_at IS NULL) THEN
            RAISE EXCEPTION 'DUPLICATE_DOCUMENT:%', v_name;
        END IF;
        INSERT INTO public.case_documents (case_id, file_name, size, type, storage_path, document_name, added_generation)
        VALUES (p_case_id, v_file->>'file_name', v_file->>'size', v_file->>'type',
                'uploads/' || v_case.request_id || '/data/' || (v_file->>'file_name'), v_name, v_gen);
        -- A re-added name must not inherit the removed document's regions.
        UPDATE public.case_document_redactions
        -- Issue #72: removed_at must be stamped with is_active=false
        -- (case_document_redactions_active_removed_at_check); this re-upload
        -- path previously left it NULL.
        SET is_active = false, removed_at = now(), removed_generation = v_gen
        WHERE case_id = p_case_id AND document_name = v_name AND is_active;
        v_upload_names := v_upload_names || (v_file->>'file_name');
        v_added := v_added + 1;
    END LOOP;

    IF p_additional_data IS NOT NULL THEN
        SELECT document_title, document_data INTO v_old_title, v_old_text
        FROM public.case_additional_documents WHERE case_id = p_case_id;
        -- Saving the same notes again isn't a change (and mustn't start a run).
        IF NOT FOUND
           OR v_old_title IS DISTINCT FROM coalesce(nullif(p_additional_data->>'title', ''), 'Additional Data')
           OR coalesce(v_old_text, '') IS DISTINCT FROM coalesce(p_additional_data->>'content', '') THEN
            INSERT INTO public.case_additional_documents (case_id, document_title, document_data)
            VALUES (p_case_id, coalesce(nullif(p_additional_data->>'title', ''), 'Additional Data'),
                    coalesce(p_additional_data->>'content', ''))
            ON CONFLICT (case_id) DO UPDATE
            SET document_title = EXCLUDED.document_title, document_data = EXCLUDED.document_data, updated_at = now();
            v_notes_changed := true;
        END IF;
    END IF;

    -- Every change was already in effect (a repeated save, or a redo of an
    -- edit that has in fact landed): don't start a pointless run.
    IF v_docs_changed = 0 AND v_removed = 0 AND v_added = 0 AND NOT v_notes_changed THEN
        RAISE EXCEPTION 'NOTHING_TO_SAVE';
    END IF;

    -- Nothing left to summarize?
    SELECT count(*) INTO v_remaining FROM public.case_documents WHERE case_id = p_case_id AND deleted_at IS NULL;
    SELECT document_data INTO v_text FROM public.case_additional_documents WHERE case_id = p_case_id;
    IF v_remaining = 0 AND coalesce(btrim(v_text), '') = '' THEN
        IF p_empty_action IS DISTINCT FROM 'archive' THEN
            RAISE EXCEPTION 'CASE_WOULD_BE_EMPTY';
        END IF;
        v_archive := true;
    END IF;

    -- Uploads from a run being superseded that haven't been converted and
    -- anonymized yet: this run takes them over (unless removed in this same
    -- save). Otherwise it would summarize before they exist and nothing
    -- would ever re-summarize them.
    SELECT coalesce(array_agg(DISTINCT f), '{}') INTO v_carried
    FROM public.case_pipeline_runs r, unnest(r.upload_files) f
    WHERE r.case_id = p_case_id AND r.status IN ('pending', 'running')
      AND r.has_uploads AND NOT r.anonymize_done
      -- still part of the case (a name removed and re-added counts as live)
      AND EXISTS (SELECT 1 FROM public.case_documents d
                  WHERE d.case_id = p_case_id AND d.document_name = public.document_key(f)
                    AND d.deleted_at IS NULL);
    v_upload_names := ARRAY(SELECT DISTINCT unnest(v_upload_names || v_carried));
    v_has_uploads := cardinality(v_upload_names) > 0;

    PERFORM public._supersede_active_runs(p_case_id);

    INSERT INTO public.case_pipeline_runs (
        id, case_id, generation, kind, status, has_uploads, upload_files,
        materialize_done, anonymize_done, summary_done,
        documents_changed, documents_removed, documents_added, created_by)
    VALUES (
        p_session_id, p_case_id, v_gen, 'edit', 'pending', v_has_uploads, v_upload_names,
        false, NOT v_has_uploads,
        -- An emptied, archived case has nothing to summarize.
        v_archive,
        v_docs_changed, v_removed, v_added, auth.uid())
    RETURNING * INTO v_run;

    UPDATE public.cases
    SET content_generation = v_gen,
        summary_status = CASE WHEN v_archive THEN 'failed' ELSE 'processing' END,
        report_status = CASE WHEN v_has_uploads THEN 'not_ready' ELSE 'verified' END,
        archived_at = CASE WHEN v_archive THEN coalesce(archived_at, now()) ELSE archived_at END
    WHERE id = p_case_id;

    IF v_archive THEN
        -- Same invariant as archive_case(): archived cases aren't shared.
        DELETE FROM public.mtb_cases WHERE case_id = p_case_id;
    END IF;

    RETURN public._run_json(v_run, false) || jsonb_build_object('archived', v_archive);
END;
$$;
