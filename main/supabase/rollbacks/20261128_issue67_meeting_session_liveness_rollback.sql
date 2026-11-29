-- Rollback for ../migrations/20261128_issue67_meeting_session_liveness.sql
--
-- Undoes: the meeting_session_status view, the reaper and its trigger, the
-- get_mtb_transcripts re-issue (restores the 20260924 body), the
-- meeting_participants.last_heartbeat column and its UPDATE grant, and the
-- heartbeat index.
--
-- It does NOT undo data: sessions the reaper closed stay 'ended' (they were
-- stale when it ran) and participant rows it closed keep left_at/left_reason
-- 'stale'. Re-opening them would resurrect the ghost rows this migration
-- exists to kill.
--
-- After running it, readers go back to their own per-reader liveness rules --
-- i.e. exactly the behaviour issue #67 describes.

DROP TRIGGER IF EXISTS expire_stale_meeting_sessions_on_heartbeat
    ON public.meeting_sessions;
DROP FUNCTION IF EXISTS public._expire_stale_meeting_sessions_on_heartbeat();

DROP FUNCTION IF EXISTS public._expire_stale_meeting_sessions();

DROP VIEW IF EXISTS public.meeting_session_status;

DROP INDEX IF EXISTS public.idx_meeting_sessions_last_heartbeat;

ALTER TABLE public.meeting_participants
    DROP COLUMN IF EXISTS last_heartbeat;

-- Restore get_mtb_transcripts to its pre-#67 body (20260924, without the
-- reaper call on the first line).
DROP FUNCTION IF EXISTS public.get_mtb_transcripts(UUID);

CREATE FUNCTION public.get_mtb_transcripts(p_mtb_id UUID)
RETURNS TABLE (
    id                      UUID,
    meeting_id              TEXT,
    mtb_id                  UUID,
    status                  TEXT,
    transcript_object_key   TEXT,
    transcript_version      INTEGER,
    mom                     JSONB,
    started_at              TIMESTAMPTZ,
    completed_at            TIMESTAMPTZ,
    error_message           TEXT,
    created_at              TIMESTAMPTZ,
    updated_at              TIMESTAMPTZ,
    session_id              UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.mtbs m
        WHERE m.id = p_mtb_id AND m.owner_id = auth.uid()
    ) AND NOT EXISTS (
        SELECT 1 FROM public.mtb_members mm
        WHERE mm.mtb_id = p_mtb_id AND mm.user_id = auth.uid()
    ) THEN
        RETURN;
    END IF;

    UPDATE public.meeting_transcripts t
    SET mtb_id = p_mtb_id,
        updated_at = now()
    FROM (
        SELECT DISTINCT ON (t2.id) t2.id AS transcript_id
        FROM public.meeting_transcripts t2
        JOIN public.meeting_sessions ms
          ON ms.mtb_id = p_mtb_id
         AND t2.started_at IS NOT NULL
         AND t2.started_at >= ms.started_at - INTERVAL '5 minutes'
         AND (
                ms.ended_at IS NULL
                OR t2.started_at <= ms.ended_at + INTERVAL '60 minutes'
         )
        WHERE t2.mtb_id IS NULL
        ORDER BY t2.id, abs(EXTRACT(EPOCH FROM (ms.started_at - t2.started_at)))
    ) m
    WHERE t.id = m.transcript_id
      AND t.mtb_id IS NULL;

    RETURN QUERY
    SELECT
        t.id,
        t.meeting_id,
        t.mtb_id,
        t.status,
        t.transcript_object_key,
        t.transcript_version,
        t.mom,
        t.started_at,
        t.completed_at,
        t.error_message,
        t.created_at,
        t.updated_at,
        ms.id AS session_id
    FROM public.meeting_transcripts t
    LEFT JOIN LATERAL (
        SELECT ms2.id
        FROM public.meeting_sessions ms2
        WHERE ms2.mtb_id = p_mtb_id
          AND t.started_at IS NOT NULL
          AND t.started_at >= ms2.started_at - INTERVAL '5 minutes'
          AND (
                ms2.ended_at IS NULL
                OR t.started_at <= ms2.ended_at + INTERVAL '60 minutes'
          )
        ORDER BY abs(EXTRACT(EPOCH FROM (ms2.started_at - t.started_at)))
        LIMIT 1
    ) ms ON TRUE
    WHERE t.mtb_id = p_mtb_id
    ORDER BY t.created_at DESC;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_mtb_transcripts(UUID) TO authenticated;
