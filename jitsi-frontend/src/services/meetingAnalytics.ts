import { getSupabaseClient, isSupabaseConfigured } from '../lib/supabase';

/**
 * Meeting Analytics Service - Correct Flow
 *
 * PRINCIPLES:
 * 1. Frontend ONLY creates/updates its OWN records: its own participant row's
 *    leave/heartbeat columns, and the shared session's heartbeat.
 * 2. Frontend NEVER closes/modifies other meetings' rows, and NEVER ends a
 *    session -- only the server-side reaper does that.
 * 3. "Is this meeting live?" is defined ONCE, in SQL: the
 *    meeting_session_status view (3-minute heartbeat cutoff), see
 *    main/supabase/migrations/20261128_issue67_meeting_session_liveness.sql.
 *    Readers ask for effective_status = 'live' instead of re-deriving it.
 * 4. The session ends when the heartbeats stop, and only the server ends it
 *    (issue #67: a browser cannot prove the room is empty -- participant rows
 *    only exist for people who bound a ticket -- and one participant's leave
 *    used to set status='ended' for everybody, which split the meeting in two
 *    when someone joined late).
 * 5. Stale sessions (every tab died without a clean leave) are closed by the
 *    server-side reaper, never by this file.
 *
 * FLOW:
 * 1. User joins → look for a session with effective_status 'live'
 *    - Found? Join that session
 *    - Not found? Create NEW session (stale ones are left alone; the reaper
 *      closes them)
 * 2. While in meeting → heartbeat every 30s on the session AND on our own
 *    participant row (that row is written server-side on join; we only ever
 *    update its heartbeat and leave columns). If the session row comes back
 *    already 'ended' -- this tab slept past the cut-off -- join-or-create
 *    runs again so we stop beating a dead row.
 * 3. User leaves (Jitsi event) or closes the tab → mark OUR participant row
 *    left. That's all. The session stays 'active' until the reaper closes it
 *    (~3 min after the last heartbeat).
 * 4. Tab dies without any of the above → heartbeats stop, and within the
 *    3-minute cutoff the server marks the session 'ended'
 *
 * SCOPE: meeting_sessions (its heartbeat and, when the room empties, its end)
 * plus the leave/heartbeat columns of OUR OWN meeting_participants row. Rows
 * themselves are written server-side by the
 * meeting_participant_identity Edge Function once it verifies this participant's
 * join ticket against profiles -- see services/meetingIdentity.ts. Writing them
 * from here was both a trust problem (the prejoin display name is whatever the
 * user typed, and it was being labelled a speaker on a clinical transcript) and
 * a duplication problem (every browser in the room inserted a row for everyone
 * else it saw). Remote participants are now counted for max_participants and
 * nothing more -- their row is theirs to heartbeat and to close.
 */

export interface MeetingSession {
  id: string;
  mtb_id: string;
  room_name: string;
  started_at: string;
  ended_at: string | null;
  total_duration_seconds: number | null;
  max_participants: number;
  status: 'active' | 'ended';
  /** From the meeting_session_status view; the one definition of liveness. */
  effective_status?: 'live' | 'stale' | 'ended';
  last_heartbeat: string;
}

export interface MeetingParticipant {
  id: string;
  meeting_session_id: string;
  participant_id: string;
  display_name: string | null;
  joined_at: string;
  left_at: string | null;
  last_heartbeat: string;
  duration_seconds: number | null;
  left_reason: string | null;
}

export interface MeetingParams {
  roomName: string;
  mtbId: string;
  mtbName?: string;
}

// Heartbeat interval - send heartbeat every 30 seconds
const HEARTBEAT_INTERVAL_MS = 30 * 1000;

// The liveness cut-off itself lives in SQL, in public.meeting_session_status
// (main/supabase/migrations/20261128_issue67_meeting_session_liveness.sql):
// 3 minutes = 6 missed heartbeats. Nothing on this side computes it any more
// -- join-or-create asks the view, and the reaper closes what ages out. The
// VM guards keep the same number as a constant (VM_ACTIVE_GRACE_MINUTES /
// VM_HEARTBEAT_GRACE_MINUTES, both 3).

export class MeetingAnalyticsService {
  private supabase = getSupabaseClient();
  private meetingSessionId: string | null = null;
  private currentParticipantId: string | null = null;
  private params: MeetingParams | null = null;
  private participantCount: number = 0;
  private maxParticipants: number = 0;
  private isTracking: boolean = false;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private hasEnded: boolean = false;

  constructor() {
    this.handleVisibilityChange = this.handleVisibilityChange.bind(this);
    this.handlePageHide = this.handlePageHide.bind(this);
  }

  /**
   * Initialize analytics tracking for a meeting
   */
  async initialize(params: MeetingParams): Promise<boolean> {
    // Debug logging removed for security (F9)
    
    if (!isSupabaseConfigured()) {
      console.error('[ANALYTICS] ❌ Supabase not configured, analytics disabled');
      return false;
    }

    if (!this.supabase) {
      console.error('[ANALYTICS] ❌ Supabase client is null');
      return false;
    }

    if (!params.mtbId || !params.roomName) {
      console.error('[ANALYTICS] ❌ Missing required params (mtbId or roomName)');
      return false;
    }

    this.params = params;
    this.hasEnded = false;

    // Set up visibility change handler (for extra heartbeat when tab becomes hidden)
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    // Tab close / refresh without a clean Jitsi leave: best-effort close of
    // our own participant row. The session itself is left for the reaper --
    // this file never ends a session, so nothing here can close the room
    // under somebody who is still in it.
    window.addEventListener('pagehide', this.handlePageHide);

    this.isTracking = true;
    // Debug logging removed for security (F9)
    return true;
  }

  /**
   * Called when the local participant joins the Jitsi room.
   *
   * Creates or joins the meeting session. It deliberately does NOT write the
   * participant row: the join ticket is bound to this Jitsi participant id by
   * the meeting_participant_identity Edge Function, which reads name and
   * profession from profiles with the service-role key. A browser cannot
   * meaningfully assert who it is, so it does not try.
   *
   * Resolves only once the session exists, so the caller can read
   * getMeetingSessionId() straight afterwards -- the bind call needs it, and the
   * endpoint rejects a bind without one.
   */
  async onLocalParticipantJoined(participantId: string): Promise<void> {
    // Debug logging removed for security (F9)
    
    if (!this.isTracking || !this.params) {
      console.error('[ANALYTICS] ❌ Not tracking or missing params');
      return;
    }

    this.currentParticipantId = participantId;

    // Get or create meeting session
    await this.getOrCreateMeetingSession();

    if (!this.meetingSessionId) {
      console.error('[ANALYTICS] ❌ Failed to get/create meeting session');
      return;
    }

    // Update participant count
    this.participantCount = 1;
    await this.updateMaxParticipants();

    // Start heartbeat
    this.startHeartbeat();
    
    // Debug logging removed for security (F9)
  }

  /**
   * Get existing recent session OR create a new one.
   * "Recent" is not decided here: the meeting_session_status view already
   * computes effective_status from the shared 3-minute cut-off, and we join
   * only a row it calls 'live'.
   */
  private async getOrCreateMeetingSession(): Promise<void> {
    if (!this.supabase || !this.params) return;

    try {
      // Query for a LIVE session only (status='active' AND heartbeat fresh).
      // Stale rows come back as 'stale' and are therefore never matched.
      const { data: existingSession, error: fetchError } = await this.supabase
        .from('meeting_session_status')
        .select('*')
        .eq('room_name', this.params.roomName)
        .eq('effective_status', 'live')
        .order('started_at', { ascending: false })
        .limit(1)
        .maybeSingle();  // Returns null if not found, no error

      if (fetchError) {
        console.error('[ANALYTICS] Error checking for session:', fetchError);
      }

      if (existingSession) {
        // Found a recent active session - join it
        this.meetingSessionId = existingSession.id;
        this.maxParticipants = existingSession.max_participants || 0;
        // Debug logging removed for security (F9)
        return;
      }

      // No recent session found - create a new one
      // Note: We do NOT close/modify stale sessions, we just ignore them
      // Debug logging removed for security (F9)
      
      const now = new Date().toISOString();
      const { data: newSession, error: insertError } = await this.supabase
        .from('meeting_sessions')
        .insert({
          mtb_id: this.params.mtbId,
          room_name: this.params.roomName,
          started_at: now,
          last_heartbeat: now,
          status: 'active',
          max_participants: 1,
        })
        .select()
        .single();

      if (insertError) {
        console.error('[ANALYTICS] ❌ Error creating session:', insertError);
        return;
      }

      this.meetingSessionId = newSession.id;
      // Debug logging removed for security (F9)

    } catch (error) {
      console.error('[ANALYTICS] ❌ Exception in getOrCreateMeetingSession:', error);
    }
  }

  /**
   * Start sending heartbeats
   */
  private startHeartbeat(): void {
    this.stopHeartbeat(); // Clear any existing

    // Debug logging removed for security (F9)
    
    // First heartbeat immediately
    this.sendHeartbeat();
    
    // Then every 30 seconds
    this.heartbeatInterval = setInterval(() => {
      this.sendHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
  }

  /**
   * Stop sending heartbeats
   */
  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  /**
   * Send a heartbeat update: the shared session row (so every reader sees the
   * room is alive) and our own participant row (so the reaper can tell that
   * this tab is still there -- issue #67).
   *
   * The session row is updated with a status='active' filter on purpose: a
   * tab that slept past the cut-off comes back to a row the reaper already
   * ended, and beating it would keep nobody informed while making this tab
   * think it is still in a live session. If no row comes back, the session is
   * over -- join-or-create again, which starts a fresh one if nobody is there.
   *
   * The participant row was inserted server-side on join, so this browser only
   * knows its (session, participant) key: a filtered UPDATE is enough, no read
   * needed, and it can only ever touch the row that is still open for THIS
   * participant id.
   */
  private async sendHeartbeat(): Promise<void> {
    if (!this.supabase || !this.meetingSessionId || this.hasEnded) return;

    try {
      const now = new Date().toISOString();

      const { data: updated, error } = await this.supabase
        .from('meeting_sessions')
        .update({ last_heartbeat: now })
        .eq('id', this.meetingSessionId)
        .eq('status', 'active')
        .select('id');

      if (error) {
        console.error('[ANALYTICS] Heartbeat error:', error.message);
      } else if (!updated || updated.length === 0) {
        // Row gone or already ended (our tab was away past the cut-off).
        // Re-join or start a session instead of heartbeating a dead row.
        // Debug logging removed for security (F9)
        await this.getOrCreateMeetingSession();
      }

      if (this.currentParticipantId && this.meetingSessionId) {
        const { error: participantError } = await this.supabase
          .from('meeting_participants')
          .update({ last_heartbeat: now })
          .eq('meeting_session_id', this.meetingSessionId)
          .eq('participant_id', this.currentParticipantId)
          .is('left_at', null);

        if (participantError) {
          console.error('[ANALYTICS] Participant heartbeat error:', participantError.message);
        }
      }
    } catch (error) {
      console.error('[ANALYTICS] Heartbeat exception:', error);
    }
  }

  /**
   * Called when a remote participant joins.
   *
   * Count only. This browser writes nothing about anyone it can see: every
   * browser in the room used to insert a row for every other participant, which
   * is how duplicates accumulated, and a remote participant's identity is not
   * this browser's to record anyway -- their own tab binds their own ticket.
   */
  async onParticipantJoined(participantId: string): Promise<void> {
    if (!this.isTracking || !this.meetingSessionId) return;
    if (participantId === this.currentParticipantId) return; // Skip self

    // Debug logging removed for security (F9)

    this.participantCount++;
    await this.updateMaxParticipants();
  }

  /**
   * Called when a remote participant leaves
   */
  async onParticipantLeft(participantId: string): Promise<void> {
    if (!this.isTracking || !this.meetingSessionId) return;
    if (participantId === this.currentParticipantId) return; // Skip self

    // Debug logging removed for security (F9)

    await this.markParticipantLeft(participantId, 'normal');
    this.participantCount = Math.max(0, this.participantCount - 1);
  }

  /**
   * Called when the local participant leaves via Jitsi event.
   *
   * Closes this participant's own row and stops the heartbeats. The session
   * itself is left alone -- it ends when the heartbeats stop (issue #67: any
   * single leave used to set status='ended' on the shared row, which made
   * every reader claim there was no meeting while the others were still
   * talking, and made the next joiner insert a second session for the same
   * room).
   */
  async onLocalParticipantLeft(reason: string = 'normal'): Promise<void> {
    if (!this.isTracking || this.hasEnded) {
      // Debug logging removed for security (F9)
      return;
    }
    
    this.hasEnded = true;
    // Debug logging removed for security (F9)
    // Debug logging removed for security (F9)

    // Stop heartbeat
    this.stopHeartbeat();

    // Mark local participant as left. Looked up by Jitsi participant id rather
    // than by row id: the row was created server-side by the bind call, so this
    // browser never learns its id. The lookup is the same (session, participant,
    // still-open row) that the remote path uses, and this browser is the only
    // one that knows the accurate left_reason -- 'normal' for a clean Jitsi
    // leave, tab_closed when the tab went away. Remote browsers do eventually
    // mark this row too, but only with their own guess at why.
    //
    // That is all a leave does now. The shared session is NOT ended here: rows
    // only exist for participants who bound a ticket, so this browser cannot
    // prove the room is empty, and ending it is what made one person's leave
    // kill the meeting for everyone (issue #67). The reaper closes the session
    // once the heartbeats stop -- within the same 3-minute grace the VM guards
    // already wait out.
    if (this.currentParticipantId) {
      await this.markParticipantLeft(this.currentParticipantId, reason);
    }

    // Cleanup
    this.cleanup();
  }

  /**
   * Mark a participant as left by Jitsi participant ID.
   *
   * Used for both the local participant (on a clean Jitsi leave, where only
   * this browser knows the real reason) and remote ones. Writes only the
   * leave-time columns -- this browser has no UPDATE grant on verified_name,
   * verified_profession or user_id, so it cannot rewrite a speaker's identity
   * after the fact even in principle.
   */
  private async markParticipantLeft(participantId: string, reason: string): Promise<void> {
    if (!this.supabase || !this.meetingSessionId) return;

    try {
      const now = new Date();
      
      // Find the participant record
      const { data: participant } = await this.supabase
        .from('meeting_participants')
        .select('*')
        .eq('meeting_session_id', this.meetingSessionId)
        .eq('participant_id', participantId)
        .is('left_at', null)
        .order('joined_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!participant) return;

      const joinedAt = new Date(participant.joined_at);
      const durationSeconds = Math.floor((now.getTime() - joinedAt.getTime()) / 1000);

      await this.supabase
        .from('meeting_participants')
        .update({
          left_at: now.toISOString(),
          duration_seconds: durationSeconds,
          left_reason: reason,
        })
        .eq('id', participant.id);

    } catch (error) {
      console.error('[ANALYTICS] Error marking participant left:', error);
    }
  }

  /**
   * Update max participants if current count is higher
   */
  private async updateMaxParticipants(): Promise<void> {
    if (!this.supabase || !this.meetingSessionId) return;

    if (this.participantCount > this.maxParticipants) {
      this.maxParticipants = this.participantCount;
      
      await this.supabase
        .from('meeting_sessions')
        .update({ max_participants: this.maxParticipants })
        .eq('id', this.meetingSessionId);
    }
  }

  /**
   * Handle visibility change - send heartbeat when tab becomes hidden
   */
  private handleVisibilityChange(): void {
    if (document.visibilityState === 'hidden' && this.isTracking && !this.hasEnded) {
      // Debug logging removed for security (F9)
      this.sendHeartbeat();
    }
  }

  /**
   * Page is going away (tab close, refresh, bfcache). One fire-and-forget
   * request to close OUR participant row. Nothing else: the session is not
   * ended here (see onLocalParticipantLeft), and a second request queued
   * behind this one would mostly be cut off by the unload anyway. Whatever
   * this misses -- a crashed tab, a killed OS process -- is closed by the
   * server-side reaper within the 3-minute cut-off.
   */
  private handlePageHide(): void {
    if (!this.isTracking || this.hasEnded || !this.meetingSessionId) return;
    // Debug logging removed for security (F9)
    this.hasEnded = true;
    this.stopHeartbeat();
    if (this.currentParticipantId) {
      void this.markParticipantLeft(this.currentParticipantId, 'tab_closed');
    }
  }

  /**
   * Cleanup resources
   */
  cleanup(): void {
    // Debug logging removed for security (F9)

    this.stopHeartbeat();
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    window.removeEventListener('pagehide', this.handlePageHide);

this.isTracking = false;
    this.meetingSessionId = null;
    this.currentParticipantId = null;
    this.params = null;
    this.participantCount = 0;
    this.maxParticipants = 0;
  }

  getMeetingSessionId(): string | null {
    return this.meetingSessionId;
  }

  isActive(): boolean {
    return this.isTracking;
  }
}

// Export singleton instance
export const meetingAnalytics = new MeetingAnalyticsService();
