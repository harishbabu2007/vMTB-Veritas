import { useState, useEffect, useCallback, useRef } from 'react';
import { supabase } from '../Supabase/client';

const POLL_INTERVAL_MS = 15_000;

// "Live" is not decided here: public.meeting_session_status computes
// effective_status from the shared 3-minute heartbeat cut-off
// (main/supabase/migrations/20261128_issue67_meeting_session_liveness.sql).
// Every reader in the app asks that view instead of re-deriving liveness,
// which is what issue #67 was about.

export interface ActiveMeeting {
  id: string;
  room_name: string;
  started_at: string;
  max_participants: number;
  last_heartbeat: string;
}

export function useActiveMeeting(mtbId: string | undefined) {
  const [activeMeeting, setActiveMeeting] = useState<ActiveMeeting | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchActiveMeeting = useCallback(async () => {
    if (!mtbId) {
      setActiveMeeting(null);
      setLoading(false);
      return;
    }

    try {
      const { data, error: fetchError } = await supabase
        .from('meeting_session_status')
        .select('id, room_name, started_at, max_participants, last_heartbeat')
        .eq('mtb_id', mtbId)
        .eq('effective_status', 'live')
        .order('started_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (fetchError) {
        console.error('Failed to fetch active meeting:', fetchError);
        setError(fetchError.message);
      } else {
        setError(null);
        setActiveMeeting(data);
      }
    } catch (err) {
      console.error('Failed to fetch active meeting:', err);
      setError('Failed to check for active meetings');
    } finally {
      setLoading(false);
    }
  }, [mtbId]);

  useEffect(() => {
    fetchActiveMeeting();

    intervalRef.current = setInterval(fetchActiveMeeting, POLL_INTERVAL_MS);

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
      }
    };
  }, [fetchActiveMeeting]);

  return { activeMeeting, loading, error, refetch: fetchActiveMeeting };
}
