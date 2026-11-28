import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import logger from './logger.js';

export interface MeetingTranscriptRow {
  meeting_id: string;
  status: string;
  transcript_object_key: string | null;
  error_message: string | null;
  /** Claim token for this PROCESSING attempt; must be passed back to complete/fail. */
  claimed_at: string | null;
  attempts: number | null;
}

export interface SegmentRow {
  meeting_id: string;
  participant_id: string;
  start_time: number | null;
  end_time: number | null;
  text: string;
  provider: string | null;
  created_at: string;
}

/**
 * A speaker whose identity was verified server-side against the vMTB account
 * that joined the meeting, snapshotted onto the participant row at join time.
 *
 * This is the only thing a transcript is allowed to attribute speech to. The
 * participant's own display_name is deliberately NOT part of this type: it is
 * free text from an editable prejoin box and carries no authority.
 */
export interface SpeakerIdentity {
  name: string;
  profession: string | null;
  userId: string | null;
}

export class SupabaseStore {
  private client: SupabaseClient;

  constructor(url: string, serviceRoleKey: string, client?: SupabaseClient) {
    this.client = client ?? createClient(url, serviceRoleKey, { auth: { persistSession: false } });
  }

  /**
   * Atomically claim a PENDING meeting, or a PROCESSING one whose lease
   * expired (the worker died mid-job). Returns null for a terminal row or a
   * live lease held elsewhere. The returned `claimed_at` is the claim token.
   */
  async claim(meetingId: string): Promise<MeetingTranscriptRow | null> {
    const { data, error } = await this.client.rpc('claim_meeting_transcript', { p_meeting_id: meetingId });
    if (error) throw new Error(`claim_meeting_transcript: ${error.message}`);
    if (!data) return null;
    const row = (Array.isArray(data) ? data[0] : data) as MeetingTranscriptRow | null;
    // PostgREST serializes a "no row matched" result of a RETURNS <table>
    // function as an object with every column null - which is truthy, so a
    // plain `if (!data)` check treats an *unclaimed* meeting as claimed and
    // reprocesses it (LLM + GCS + /stop-jitsi) on every redelivery. Only a
    // PROCESSING row carrying our meeting_id actually won the claim.
    if (!row || row.meeting_id == null || row.status !== 'PROCESSING') return null;
    return row;
  }

  /**
   * The row's current status, or null when there is no row. Used after a
   * refused claim to tell "terminal" (ack) from "live lease held by another
   * delivery" (PROCESSING: retry later, or a dead worker's job is lost).
   */
  async transcriptStatus(meetingId: string): Promise<string | null> {
    const { data, error } = await this.client
      .from('meeting_transcripts')
      .select('status')
      .eq('meeting_id', meetingId)
      .maybeSingle();
    if (error) throw new Error(`read transcript status: ${error.message}`);
    return (data as { status?: string } | null)?.status ?? null;
  }

  async fetchSegments(meetingId: string): Promise<SegmentRow[]> {
    const { data, error } = await this.client
      .from('meeting_transcript_segments')
      .select('*')
      .eq('meeting_id', meetingId)
      .order('start_time', { ascending: true });
    if (error) throw new Error(`fetch segments: ${error.message}`);
    return (data ?? []) as SegmentRow[];
  }

  async complete(
    meetingId: string,
    objectKey: string,
    version: number,
    mom: unknown,
    claimedAt: string | null,
  ): Promise<void> {
    const { data, error } = await this.client.rpc('complete_meeting_transcript', {
      p_meeting_id: meetingId,
      p_object_key: objectKey,
      p_version: version,
      p_mom: mom ?? null,
      p_claimed_at: claimedAt,
    });
    if (error) throw new Error(`complete_meeting_transcript: ${error.message}`);
    // Same all-nulls serialization as claim(): a truthy data object does not
    // mean the status transition happened. Row stuck non-PROCESSING means the
    // artifacts are uploaded but the DB row disagrees - surface it loudly.
    const row = (Array.isArray(data) ? data[0] : data) as { meeting_id?: string | null } | null;
    if (!row || row.meeting_id == null) {
      logger.warn({ meetingId }, 'store: complete_meeting_transcript matched no PROCESSING row');
    }
  }

  async fail(meetingId: string, errorMessage: string, claimedAt: string | null): Promise<void> {
    const { error } = await this.client.rpc('fail_meeting_transcript', {
      p_meeting_id: meetingId,
      p_error_message: errorMessage.slice(0, 2000),
      p_claimed_at: claimedAt,
    });
    if (error) {
      logger.warn({ err: error.message, meetingId }, 'store: fail_meeting_transcript failed');
    }
  }

  /**
   * True when any analytics session (written by jitsi-frontend) has sent a
   * heartbeat recently - i.e. someone is in a meeting right now. Used as the
   * safety valve before tearing the Jitsi VM down.
   *
   * The cut-off is `withinMinutes` (VM_ACTIVE_GRACE_MINUTES in worker.ts,
   * 3). It must stay equal to the INTERVAL baked into
   * public.meeting_session_status - the one place liveness is defined for
   * every other reader (issue #67,
   * main/supabase/migrations/20261128_issue67_meeting_session_liveness.sql).
   * This query deliberately does not read that view: the worker is a money
   * path and keeps its own, visible, fail-closed predicate - a browser
   * heartbeat is a hint, not proof.
   */
  async hasActiveSession(withinMinutes = 3): Promise<boolean> {
    const cutoff = new Date(Date.now() - withinMinutes * 60_000).toISOString();
    const { data, error } = await this.client
      .from('meeting_sessions')
      .select('id')
      .eq('status', 'active')
      .gte('last_heartbeat', cutoff)
      .limit(1);
    if (error) throw new Error(`hasActiveSession: ${error.message}`);
    return (data ?? []).length > 0;
  }

  /**
   * Resolve opaque JVB transcription tags ("9f4a4375-a0") to server-verified
   * speaker identities.
   *
   * Only the meeting_participant_identity Edge Function writes the
   * verified_* columns, and it does so after checking a short-lived join ticket
   * against profiles. So a row carrying a verified_name is an account this
   * transcript can attribute; a row without one is a participant whose join was
   * never bound, and callers must label those as unverified rather than fall
   * back to display_name -- which is whatever the person typed into the Jitsi
   * prejoin box and is not evidence of anything.
   *
   * Correlation logic:
   *   - a transcription tag is the Jitsi endpoint id plus an audio-channel
   *     suffix ("-a0"), so we strip it and match participant_id directly
   *   - only participant rows whose meeting session overlaps the transcript's
   *     time window are considered (newest record wins per endpoint id)
   *
   * Returns a map keyed by the ORIGINAL tag. Missing entries / failures mean
   * "unverified" and callers fall back to "Speaker N - unverified" labels.
   */
  async resolveParticipantNames(segments: SegmentRow[]): Promise<Map<string, SpeakerIdentity | null>> {
    const result = new Map<string, SpeakerIdentity | null>();
    if (!segments.length) return result;

    const times = segments
      .flatMap((s) => [s.start_time, s.end_time])
      .filter((t): t is number => t != null);
    if (!times.length) return result;

    // Slack of 60s on both ends to absorb clock skew between JVB and clients.
    const windowStart = new Date(Math.min(...times) * 1000 - 60_000).toISOString();
    const windowEnd = new Date(Math.max(...times) * 1000 + 60_000).toISOString();

    const tags = [...new Set(segments.map((s) => s.participant_id).filter(Boolean))] as string[];
    const baseOf = (tag: string) => tag.replace(/-[a-z]\d+$/i, '');
    const bases = [...new Set(tags.map(baseOf))];

    try {
      const { data: parts, error } = await this.client
        .from('meeting_participants')
        .select('participant_id, verified_name, verified_profession, user_id, meeting_session_id, joined_at')
        .in('participant_id', bases)
        // Fail closed: no verified name means no attribution, ever.
        .not('verified_name', 'is', null);
      if (error) throw new Error(error.message);

      const rows = (parts ?? []) as Array<{
        participant_id: string;
        verified_name: string;
        verified_profession: string | null;
        user_id: string | null;
        meeting_session_id: string;
        joined_at: string;
      }>;
      if (!rows.length) return result;

      const sessionIds = [...new Set(rows.map((r) => r.meeting_session_id))];
      const { data: sessions, error: sessErr } = await this.client
        .from('meeting_sessions')
        .select('id, started_at, ended_at')
        .in('id', sessionIds);
      if (sessErr) throw new Error(sessErr.message);

      // Keep only sessions that overlap the transcript time window.
      const overlapping = new Set(
        ((sessions ?? []) as Array<{ id: string; started_at: string; ended_at: string | null }>)
          .filter((s) => s.started_at <= windowEnd && (!s.ended_at || s.ended_at >= windowStart))
          .map((s) => s.id),
      );

      // Newest record wins per endpoint id.
      const best = new Map<string, { identity: SpeakerIdentity; joinedAt: string }>();
      for (const r of rows) {
        if (!overlapping.has(r.meeting_session_id)) continue;
        // `.not('verified_name','is',null)` also admits an empty string, which
        // would render as ", Medical oncologist" with nobody in front of it.
        if (!r.verified_name?.trim()) continue;
        const prev = best.get(r.participant_id);
        if (!prev || r.joined_at > prev.joinedAt) {
          best.set(r.participant_id, {
            identity: {
              name: r.verified_name,
              profession: r.verified_profession,
              userId: r.user_id,
            },
            joinedAt: r.joined_at,
          });
        }
      }

      for (const tag of tags) {
        const hit = best.get(baseOf(tag));
        result.set(tag, hit ? hit.identity : null);
      }
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'store: participant identity resolution failed; falling back to unverified Speaker N labels',
      );
    }
    return result;
  }
}