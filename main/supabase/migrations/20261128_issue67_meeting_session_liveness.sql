-- Issue #67: meetings can stay "in progress" forever, and "is this meeting
-- live?" is decided differently in every reader.
--
-- meeting_sessions.status only stores 'active' | 'ended'. The third real
-- state -- stale, i.e. every tab died without a clean leave -- was not stored
-- anywhere, so each reader rebuilt liveness with its own rule (heartbeat
-- cutoffs of 2 min in the main app, 3 min in the worker and the reaper, and
-- no heartbeat check at all on the meeting detail page and the history list).
-- Three consequences, all reported live: a ghost session that shows "Meeting
-- in progress" forever; screens that disagree; and -- because the whole room
-- shares one session row -- ANY participant's leave setting status='ended'
-- for everybody, after which a late joiner inserts a second session row for
-- the same room and the history splits in two.
--
-- Changes:
--   1. meeting_participants.last_heartbeat -- per-participant freshness, so
--      the reaper can tell a live tab from one that died.
--   2. public.meeting_session_status -- ONE definition of live/stale/ended
--      (3-minute heartbeat cutoff). Every reader that can reach PostgREST
--      reads effective_status from it; the two services that keep their own
--      query (transcript-worker, jitsi-activation-backend) keep the same
--      3-minute constant, documented as pointing here.
--   3. public._expire_stale_meeting_sessions() -- server-side reaper: ends
--      sessions whose freshest heartbeat is older than the cutoff, stamps
--      ended_at at the last heartbeat, recomputes the duration and closes the
--      participant rows that were left open.
--   4. Scheduling: no pg_cron, no Cloud Scheduler. The reaper is piggy-backed
--      on calls that already happen -- every heartbeat (an AFTER INSERT OR
--      UPDATE trigger on meeting_sessions) and every read of the meeting
--      history (get_mtb_transcripts) -- so it runs at ~30 s resolution while
--      any meeting is live and at least whenever anybody looks at a meeting
--      page (which is exactly when a ghost is visible). Same trick as
--      _expire_stale_runs for case runs.
--   5. Repair: the reaper is run once here, closing the known ghost session
--      (active since 2026-11-02, last heartbeat 5 minutes after it started).
--
-- The session ends when NOBODY is left, not when somebody leaves: a client
-- only ever closes its OWN participant row on leave. It never ends the shared
-- session -- rows only exist for participants who bound a ticket, so a browser
-- cannot prove the room is empty (issue #67: one participant's leave used to
-- set status='ended' for everybody). The reaper below ends it once the
-- heartbeats stop, up to 3 minutes later, which is the grace the VM guards
-- already wait out.
--
-- Rollback: ../rollbacks/20261128_issue67_meeting_session_liveness_rollback.sql


-- ---------------------------------------------------------------------------
-- 1. Per-participant heartbeat
-- ---------------------------------------------------------------------------
-- The join is written server-side by the meeting_participant_identity Edge
-- Function (clients have no INSERT here), so the column defaults to now() and
-- a row is fresh from the moment it exists even before its first heartbeat.
-- Clients may heartbeat only their OWN row: they know (session, participant)
-- and update with filters, so no new read path is needed.
ALTER TABLE public.meeting_participants
    ADD COLUMN IF NOT EXISTS last_heartbeat TIMESTAMPTZ NOT NULL DEFAULT now();

COMMENT ON COLUMN public.meeting_participants.last_heartbeat IS
    'Freshness of THIS participant, refreshed every 30 s by the browser that owns the row. A row whose tab died stops here and ages out after the 3-minute liveness cutoff; left_at is only set by a clean leave or by _expire_stale_meeting_sessions().';

-- Same column-level pattern as 20261002: markParticipantLeft() may write the
-- leave columns, and now the heartbeat. Identity columns stay out of both.
GRANT UPDATE (last_heartbeat)
    ON public.meeting_participants TO anon, authenticated;


-- ---------------------------------------------------------------------------
-- 2. The single definition of "is this meeting live?"
-- ---------------------------------------------------------------------------
-- effective_status:
--   'live'   status='active' AND a heartbeat (or, for a row that has never
--            heartbeated, its start) within the last 3 minutes
--   'stale'  status='active' but every tab is gone -- this state used to be
--            recomputed by each reader with its own cut-off
--   'ended'  status='ended'
--
-- The 3 minutes is 6 missed heartbeats (the interval is 30 s) and is the one
-- constant everyone else must match: jitsi-frontend's join-or-create, and the
-- grace values VM_ACTIVE_GRACE_MINUTES / VM_HEARTBEAT_GRACE_MINUTES.
-- Note: `ms.*` is expanded to explicit column names when the view is created,
-- so a column added to meeting_sessions later needs a CREATE OR REPLACE of
-- this view too.
CREATE OR REPLACE VIEW public.meeting_session_status AS
SELECT
    ms.*,
    CASE
        WHEN ms.status = 'ended' THEN 'ended'::text
        WHEN COALESCE(ms.last_heartbeat, ms.started_at)
             > now() - INTERVAL '3 minutes' THEN 'live'::text
        ELSE 'stale'::text
    END AS effective_status
FROM public.meeting_sessions ms;

-- meeting_sessions has RLS disabled, but run with the caller's rights anyway
-- so that turning RLS on later does not silently expose every MTB's sessions
-- through this view (same reasoning as mtb_meeting_stats in 20261010).
ALTER VIEW public.meeting_session_status SET (security_invoker = true);

GRANT SELECT ON public.meeting_session_status TO anon, authenticated, service_role;

-- The reaper and the active-meeting indicator both scan by heartbeat.
CREATE INDEX IF NOT EXISTS idx_meeting_sessions_last_heartbeat
    ON public.meeting_sessions (last_heartbeat);


-- ---------------------------------------------------------------------------
-- 3. The reaper
-- ---------------------------------------------------------------------------
-- Closes every session whose freshest heartbeat is older than the cutoff:
--   * status = 'ended', ended_at = last_heartbeat (the meeting stopped when
--     the last tab died, not when the migration ran)
--   * total_duration_seconds recomputed from started_at to that point
--   * every participant row still open on those sessions is closed too, with
--     left_reason 'stale'
--
-- Idempotent, and the staleness check lives in the UPDATE itself rather than
-- in a SELECT-then-update: a heartbeat landing between the two would hold the
-- row lock and, with only `status='active'` re-checked, the session that just
-- came back would still be closed. `RETURNING id` hands back exactly the rows
-- that were actually ended, so the participant close below stays in step.
CREATE OR REPLACE FUNCTION public._expire_stale_meeting_sessions()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_ids UUID[];
BEGIN
    WITH ended AS (
        UPDATE public.meeting_sessions ms
        SET status              = 'ended',
            ended_at            = COALESCE(ms.last_heartbeat, ms.started_at),
            total_duration_seconds = GREATEST(
                0,
                floor(EXTRACT(EPOCH FROM (
                    COALESCE(ms.last_heartbeat, ms.started_at) - ms.started_at
                )))::integer
            ),
            updated_at          = now()
        WHERE ms.status = 'active'
          AND COALESCE(ms.last_heartbeat, ms.started_at)
              < now() - INTERVAL '3 minutes'
        RETURNING ms.id
    )
    SELECT array_agg(id) INTO v_ids FROM ended;

    IF v_ids IS NULL THEN
        RETURN 0;
    END IF;

    UPDATE public.meeting_participants p
    SET left_at           = COALESCE(p.last_heartbeat, p.joined_at),
        duration_seconds  = GREATEST(
            0,
            floor(EXTRACT(EPOCH FROM (
                COALESCE(p.last_heartbeat, p.joined_at) - p.joined_at
            )))::integer
        ),
        left_reason       = 'stale'
    WHERE p.meeting_session_id = ANY(v_ids)
      AND p.left_at IS NULL;

    RETURN array_length(v_ids, 1);
END;
$$;

-- Bookkeeping only, and it writes rows: no client should be able to invoke it
-- directly. It runs with definer rights from the trigger and from
-- get_mtb_transcripts below.
REVOKE ALL ON FUNCTION public._expire_stale_meeting_sessions()
    FROM PUBLIC, anon, authenticated;


-- ---------------------------------------------------------------------------
-- 4. Scheduling: piggy-back on the calls that already happen
-- ---------------------------------------------------------------------------
-- 4a. Every heartbeat. Browsers update meeting_sessions.last_heartbeat every
--     30 s, so as long as any meeting anywhere is live, stale rows from other
--     meetings are closed within ~30 s -- no scheduler, no extension.
--
--     SECURITY DEFINER is required, not cosmetic: the trigger runs as
--     whoever wrote the row (anon/authenticated), and the reaper is
--     deliberately revoked from them, so without this every session INSERT
--     and heartbeat from a browser fails with "permission denied for
--     function _expire_stale_meeting_sessions".
CREATE OR REPLACE FUNCTION public._expire_stale_meeting_sessions_on_heartbeat()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    -- Only an 'active' row can have stale siblings, and the reaper's own
    -- UPDATE lands here with status='ended', so this cannot recurse.
    -- (OLD is deliberately never read: it is unassigned in an AFTER INSERT
    -- row, and AND/OR do not guarantee left-to-right evaluation.)
    IF NEW.status IS DISTINCT FROM 'active' THEN
        RETURN NEW;
    END IF;

    PERFORM public._expire_stale_meeting_sessions();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS expire_stale_meeting_sessions_on_heartbeat
    ON public.meeting_sessions;
CREATE TRIGGER expire_stale_meeting_sessions_on_heartbeat
    AFTER INSERT OR UPDATE ON public.meeting_sessions
    FOR EACH ROW
    EXECUTE FUNCTION public._expire_stale_meeting_sessions_on_heartbeat();


-- 4b. Every read of the meeting history. get_mtb_transcripts is the RPC behind
--     the history list and the detail page, so opening a meeting page -- the
--     exact moment a ghost "Meeting in progress" would be shown -- reaps first
--     and reads afterwards. This is the path that runs even when no meeting
--     anywhere is heartbeating.
--
--     Re-issued verbatim from 20260924_get_mtb_transcripts_session_link.sql
--     (no signature or body change besides the PERFORM on the first line).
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
-- VOLATILE (default): the auto-link below runs an UPDATE, which a
-- STABLE function is not allowed to do at runtime.
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    -- Close ghost sessions before anything is read, for every caller (the
    -- access gate below still applies to the data that comes back).
    PERFORM public._expire_stale_meeting_sessions();

    -- Access gate: owner OR member. MTB owners are NOT stored in
    -- mtb_members (only join-code members are), so a members-only check
    -- would lock owners out of their own transcripts and also skip the
    -- auto-link below. (Alias mm is required: an unqualified mtb_id is
    -- ambiguous with the mtb_id OUT parameter from RETURNS TABLE.)
    IF NOT EXISTS (
        SELECT 1 FROM public.mtbs m
        WHERE m.id = p_mtb_id AND m.owner_id = auth.uid()
    ) AND NOT EXISTS (
        SELECT 1 FROM public.mtb_members mm
        WHERE mm.mtb_id = p_mtb_id AND mm.user_id = auth.uid()
    ) THEN
        RETURN;
    END IF;

    -- Auto-link unlinked transcripts to this MTB via a time-window match.
    -- Transcript rows are created by the proxy with only the Jitsi conference
    -- id; meeting_sessions carry mtb_id + room_name. A transcript that started
    -- during (or shortly around) a session for this MTB belongs to that MTB.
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

    -- Now every row for this MTB has mtb_id set (either already or just linked).
    -- Attach the best-matching session id for the frontend join.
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


-- ---------------------------------------------------------------------------
-- 5. Repair: close the existing ghost now
-- ---------------------------------------------------------------------------
-- One row has been status='active' since 2026-11-02 with a heartbeat 5
-- minutes after it started; the detail page has been showing "Meeting in
-- progress" for it ever since. Running the reaper here (and on every later
-- read) closes it, its participant rows and every other stale row in one go.
SELECT public._expire_stale_meeting_sessions();
