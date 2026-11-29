import logger from './logger.js';
import type { SupabaseStore, SegmentRow, SpeakerIdentity } from './supabase.js';
import type { GcsClient } from './gcs.js';
import type { LlmConfig } from './llm.js';
import { generateMom } from './llm.js';
import { assignSpeakers, groupBySpeaker, speakerLabel } from './speakers.js';

export const TRANSCRIPT_VERSION = 1;

export interface WorkerDeps {
  supabase: SupabaseStore;
  gcs: GcsClient;
  llm: LlmConfig;
  /** Teardown hook: when set, finished meetings stop the Jitsi VM. */
  vm?: { activatorUrl: string };
  /** Override the post-completion settle wait (tests pass a no-op). */
  settle?: () => Promise<void>;
  /** Max time stopVmIfQuiet may wait/retry (tests pass 0 for one-shot). */
  stopMaxWaitMs?: number;
  /** Delay between live-session rechecks and stop retries. */
  stopPollIntervalMs?: number;
  /** Injectable sleep so tests can skip real delays. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Injectable ID-token mint for /stop-jitsi (tests pass a stub). Must resolve
   * to a full `Authorization` header value ("Bearer <token>") or reject.
   */
  fetchIdToken?: (audience: string) => Promise<string>;
}

/**
 * Minutes of analytics silence that qualify the room as truly empty.
 *
 * MUST equal the INTERVAL in public.meeting_session_status -- the single
 * definition of "live" for every reader (issue #67,
 * main/supabase/migrations/20261128_issue67_meeting_session_liveness.sql) --
 * and the backend's VM_HEARTBEAT_GRACE_MINUTES (also 3). This service shares
 * no code with the main app, so it keeps the same constant by value.
 */
const VM_ACTIVE_GRACE_MINUTES = 3;

/**
 * Default budget for stopVmIfQuiet within one Pub/Sub delivery: wait out the
 * live-session grace (stale tab-close ghosts) and retry transient /stop-jitsi
 * failures. Sized to fit Cloud Run's 600s request timeout with headroom.
 */
const DEFAULT_STOP_MAX_WAIT_MS = 240_000;
const DEFAULT_STOP_POLL_INTERVAL_MS = 15_000;

/**
 * Grace period after meeting.completed before the first segment read.
 * The proxy awaits in-flight inserts before publishing, but this covers any
 * residual replication lag so the artifact is never missing the tail.
 */
const SEGMENT_SETTLE_MS = 3_000;

function defaultSettle(): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, SEGMENT_SETTLE_MS);
    t.unref?.();
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Mint a Google ID token for the activation backend. Uses IdTokenClient's
 * getRequestHeaders() - NOT getAccessToken(), which lives on OAuth2Client,
 * sees no refresh_token on a service-account token client, and always throws
 * "No refresh token or refresh handler callback is set."
 */
async function defaultFetchIdToken(audience: string): Promise<string> {
  const { GoogleAuth } = await import('google-auth-library');
  const auth = new GoogleAuth();
  const client = await auth.getIdTokenClient(audience);
  const headers = await client.getRequestHeaders();
  const authHeader = headers.get('Authorization');
  if (!authHeader) throw new Error('ID-token client returned no Authorization header');
  return authHeader;
}

export type Outcome =
  | { kind: 'completed' }
  | { kind: 'already-processed' }
  /** Another delivery holds a live lease: not acked, so Pub/Sub retries later. */
  | { kind: 'leased' }
  | { kind: 'failed'; error: string };

export interface TranscriptArtifact {
  schema: 'vmtb-transcript/1';
  meeting_id: string;
  version: number;
  generated_at: string;
  segment_count: number;
  segments: Array<{
    participant_id: string;
    /** Rendered label, e.g. "Priya Sharma, Medical oncologist" or "Speaker 1 - unverified". */
    speaker: string;
    /**
     * The verified identity behind that label, as structured fields so consumers
     * can filter or group by specialty without re-parsing `speaker`. All three
     * are null together for an unverified speaker.
     */
    speaker_name: string | null;
    speaker_profession: string | null;
    user_id: string | null;
    start_time: number | null;
    end_time: number | null;
    text: string;
    provider: string | null;
  }>;
  text: string;
}

/**
 * One meeting.completed job:
 *   claim (idempotent, with lease) -> read segments -> upload artifacts to GCS
 *   -> generate MoM -> mark COMPLETED.
 *
 * Any processing error marks the row FAILED and is *acked* (HTTP 200): retrying
 * the same immutable meeting won't fix it, so we record the failure instead.
 * Only infra failures during the claim itself are left to Pub/Sub redelivery.
 *
 * A claim that returns nothing means the row is terminal (COMPLETED/FAILED),
 * unknown, or still PROCESSING under another delivery's live lease. Terminal
 * and unknown are acked. A live lease is NOT acked (`leased` -> 503): if that
 * other worker died, this message is the only thing that can bring the job
 * back once the lease expires, so Pub/Sub must keep retrying it.
 */
export async function processMeeting(meetingId: string, deps: WorkerDeps, now = Date.now): Promise<Outcome> {
  let claimed;
  try {
    claimed = await deps.supabase.claim(meetingId);
  } catch (err) {
    // DB unavailable -> don't claim, let Pub/Sub redeliver.
    logger.error({ meetingId, err: err instanceof Error ? err.message : String(err) }, 'worker: claim failed');
    throw err;
  }

  if (!claimed?.meeting_id) {
    // Throws on a DB error -> 500 -> redelivered, same as a failed claim.
    if ((await deps.supabase.transcriptStatus(meetingId)) === 'PROCESSING') {
      logger.info({ meetingId }, 'worker: live lease held by another delivery; asking Pub/Sub to retry later');
      return { kind: 'leased' };
    }
    logger.info({ meetingId }, 'worker: already processed or unknown; acking');
    await stopVmIfQuiet(meetingId, deps);
    return { kind: 'already-processed' };
  }

  const claimToken = claimed.claimed_at ?? null;

  try {
    // Let straggler segment inserts land before the single fetch below.
    // Tests inject a no-op; production waits SEGMENT_SETTLE_MS.
    await (deps.settle ?? defaultSettle)();
    const segments = await deps.supabase.fetchSegments(meetingId);

    // Resolve opaque participant tags to verified speaker identities (best
    // effort). Unresolvable tags stay unverified -- they are never guessed at
    // from the participant's self-declared display name.
    let identityMap = new Map<string, SpeakerIdentity | null>();
    try {
      identityMap = await deps.supabase.resolveParticipantNames(segments);
    } catch (err) {
      logger.warn(
        { meetingId, err: err instanceof Error ? err.message : String(err) },
        'worker: speaker identity resolution failed; using unverified Speaker N labels',
      );
    }
    const labels = assignSpeakers(segments, identityMap);

    const artifact = buildArtifact(meetingId, segments, now, identityMap);

    const objectKey = `meetings/${meetingId}/transcript/transcript-v${TRANSCRIPT_VERSION}.json`;
    await deps.gcs.upload(objectKey, JSON.stringify(artifact, null, 2), 'application/json');
    await deps.gcs.upload(
      `meetings/${meetingId}/transcript/transcript-v${TRANSCRIPT_VERSION}.txt`,
      artifact.text,
      'text/plain',
    );

    const mom = await generateMom(segments, deps.llm, undefined, labels);

    await deps.supabase.complete(meetingId, objectKey, TRANSCRIPT_VERSION, mom, claimToken);
    logger.info({ meetingId, segments: segments.length, mom: Boolean(mom) }, 'worker: meeting completed');
    await stopVmIfQuiet(meetingId, deps);
    return { kind: 'completed' };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error({ meetingId, err: error }, 'worker: processing failed, marking FAILED');
    await deps.supabase.fail(meetingId, error, claimToken);
    await stopVmIfQuiet(meetingId, deps);
    return { kind: 'failed', error };
  }
}

/**
 * Automatic VM teardown: once a meeting has been fully processed, ask the
 * activation backend to stop the Jitsi VM so an idle machine never bills
 * overnight. Never throws - a teardown failure must not affect the meeting's
 * outcome (which is already recorded).
 *
 * Safety valve + retry (no external scheduler):
 *   - if any analytics session still has a fresh heartbeat, re-check until the
 *     wait budget is exhausted. A participant who closed the tab without a
 *     clean Jitsi leave leaves status='active' with a heartbeat at most ~30s
 *     old; after VM_ACTIVE_GRACE_MINUTES of silence the row ages out and the
 *     stop proceeds. Previously this was a single one-shot check, so a ghost
 *     session permanently skipped the stop. (The server-side reaper in
 *     main/supabase/migrations/20261128_issue67_meeting_session_liveness.sql
 *     now closes such rows itself, but this guard stays: a heartbeat is only
 *     a hint, and it is this check that decides whether a billable VM stops.)
 *   - transient /stop-jitsi failures (network, 5xx from GCP stop) retry within
 *     the same budget; 4xx responses are terminal (retrying a rejected token
 *     only spins the budget).
 *   - fail-closed on auth: without a valid ID token no POST is ever sent.
 */
export async function stopVmIfQuiet(meetingId: string, deps: WorkerDeps): Promise<void> {
  const activatorUrl = deps.vm?.activatorUrl?.replace(/\/$/, '');
  if (!activatorUrl) {
    logger.debug({ meetingId }, 'vm: JITSI_ACTIVATOR_URL not set, skipping VM stop');
    return;
  }

  const maxWaitMs = deps.stopMaxWaitMs ?? DEFAULT_STOP_MAX_WAIT_MS;
  const pollMs = deps.stopPollIntervalMs ?? DEFAULT_STOP_POLL_INTERVAL_MS;
  const sleep = deps.sleep ?? defaultSleep;
  const deadline = Date.now() + maxWaitMs;

  const outOfBudget = () => Date.now() >= deadline;
  const remaining = () => Math.max(0, deadline - Date.now());

  // Phase 1: wait until no analytics session has heartbeated within the grace.
  for (;;) {
    let active: boolean;
    try {
      active = await deps.supabase.hasActiveSession(VM_ACTIVE_GRACE_MINUTES);
    } catch (err) {
      logger.warn(
        { meetingId, err: err instanceof Error ? err.message : String(err) },
        'vm: active-session check failed',
      );
      if (outOfBudget()) return;
      await sleep(Math.min(pollMs, remaining() || 1));
      continue;
    }

    if (!active) break;

    if (outOfBudget()) {
      logger.warn({ meetingId }, 'vm: live session still present after wait budget; giving up');
      return;
    }
    logger.info(
      { meetingId, remainingMs: remaining() },
      'vm: live session detected, rechecking until grace expires',
    );
    await sleep(Math.min(pollMs, remaining() || 1));
  }

  // Phase 2: POST /stop-jitsi, retrying transient failures within the budget.
  //
  // Auth is mandatory. The backend rejects unauthenticated calls with 401, so
  // a tokenless POST is a guaranteed failure that only burns the budget - and
  // (paired with 401 redeliveries) a self-sustaining loop that kept both Cloud
  // Run services warm for days in Oct 2026. The mint is retried inside the
  // budget, but the POST is never sent without a token.
  const fetchIdToken = deps.fetchIdToken ?? defaultFetchIdToken;
  let authHeader: string | null = null;

  for (;;) {
    if (!authHeader) {
      try {
        authHeader = await fetchIdToken(activatorUrl);
        logger.info({ meetingId }, 'vm: fetched ID token for /stop-jitsi');
      } catch (err) {
        logger.warn(
          { meetingId, err: err instanceof Error ? err.message : String(err) },
          'vm: failed to fetch ID token for /stop-jitsi',
        );
      }
      if (!authHeader) {
        if (outOfBudget()) {
          logger.error({ meetingId }, 'vm: no ID token within budget; skipping /stop-jitsi (never POST unauthenticated)');
          return;
        }
        await sleep(Math.min(pollMs, remaining() || 1));
        continue;
      }
    }

    try {
      const res = await fetch(`${activatorUrl}/stop-jitsi`, {
        method: 'POST',
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        logger.info({ meetingId, status: res.status }, 'vm: /stop-jitsi fired successfully');
        return;
      }
      logger.warn({ meetingId, status: res.status }, 'vm: /stop-jitsi returned non-ok status');
      // 4xx means the request itself is wrong - a rejected token or bad URL
      // will not heal by retrying, so stop immediately instead of spinning
      // through the whole budget (408/429 are the transient exceptions).
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        logger.error({ meetingId, status: res.status }, 'vm: /stop-jitsi rejected the request; not retrying');
        return;
      }
    } catch (err) {
      logger.warn(
        { meetingId, err: err instanceof Error ? err.message : String(err) },
        'vm: /stop-jitsi call failed',
      );
    }

    if (outOfBudget()) {
      logger.warn({ meetingId }, 'vm: stop retries exhausted within budget');
      return;
    }
    await sleep(Math.min(pollMs, remaining() || 1));
  }
}

export function buildArtifact(
  meetingId: string,
  segments: SegmentRow[],
  now: () => number = Date.now,
  identities?: Map<string, SpeakerIdentity | null>,
): TranscriptArtifact {
  const resolved = assignSpeakers(segments, identities);
  const normalized = segments.map((s) => {
    const identity = identities?.get(s.participant_id) ?? null;
    return {
      participant_id: s.participant_id,
      speaker: speakerLabel(resolved, s.participant_id),
      speaker_name: identity?.name ?? null,
      speaker_profession: identity?.profession ?? null,
      user_id: identity?.userId ?? null,
      start_time: s.start_time,
      end_time: s.end_time,
      text: s.text,
      provider: s.provider,
    };
  });
  // Readable form: consecutive same-speaker fragments stitched into paragraphs.
  const lines = groupBySpeaker(segments, resolved);
  return {
    schema: 'vmtb-transcript/1',
    meeting_id: meetingId,
    version: TRANSCRIPT_VERSION,
    generated_at: new Date(now()).toISOString(),
    segment_count: normalized.length,
    segments: normalized,
    // Square brackets, not a colon: medical speech is full of colons
    // ("Assessment: stable disease") and this line has to stay re-parseable.
    text: lines.map((l) => `[${l.speaker}] ${l.text}`).join('\n\n'),
  };
}