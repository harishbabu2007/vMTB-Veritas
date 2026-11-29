# Meeting Transcription Pipeline — Architecture

Bridge-based transcription for Jitsi meetings in the vMTB Veritas platform.
Audio stays inside GCP; nothing audio-related leaves the project.

This is entirely separate from the document-AI pipeline
(`docs/DOCUMENT_AI_PIPELINE.md`), which anonymizes/summarizes *uploaded case
documents* and shares nothing with this pipeline. See also
`docs/JITSI_VM_OPERATIONS.md` (VM lifecycle, custom domain, cost model),
`docs/JITSI_TRANSCRIPTION_CONFIG.md` (Prosody/Jicofo wiring on the VM), and
`docs/GPU_ACCESS_MUMBAI.md` (standing GPU-region runbook — not yet executed;
these services currently run in `asia-southeast1`/Singapore).

```
                              ┌────────────────────────────────────────────┐
                              │                    GCP                      │
                              │                                            │
 Jitsi Video Bridge (JVB)     │                                            │
 (external, live on the VM)   │                                            │
 ───────────WS────────────────▶  opus-transcriber-proxy   (Cloud Run)      │
    JVB protocol:             │        │ decode Opus → PCM16 16k mono      │
    ping / start / media      │        │ per-participant STT connection    │
    (base64 Opus frames)      │        ▼                                   │
                              │  stt-service             (Cloud Run GPU)   │
                              │  faster-whisper (multilingual, medium)     │
                              │        │ partial / final segments          │
                              │        ▼                                   │
                              │  Supabase                                   │
                              │  meeting_transcript_segments (FINAL only)   │
                              │        │  meeting ends (WS close)           │
                              │        ▼                                   │
                              │  Pub/Sub  meeting.completed                 │
                              │        │  push                             │
                              │        ▼                                   │
                              │  transcript-worker       (Cloud Run)       │
                              │  claim → GCS artifacts → LLM MoM → COMPLETED│
                              └────────────────────────────────────────────┘
```

## Components

| Component | Language | Where it lives | Job |
|---|---|---|---|
| JVB (external) | — | not in this repo | Owns the meeting; speaks the bridge-based transcription protocol |
| `opus-transcriber-proxy` | TypeScript | `opus-transcriber-proxy/` | Accepts one WebSocket per meeting, decodes participant-tagged Opus → PCM16, streams to STT, persists final segments, publishes the completion event |
| `stt-service` | Python/FastAPI | `stt-service/` | WhisperLive-compatible streaming endpoint backed by faster-whisper (multilingual `medium`), committed-prefix streaming policy |
| Supabase | SQL | `main/supabase/migrations/20260820_meeting_transcripts.sql` | `meeting_transcripts` (status, GCS key, MoM) + `meeting_transcript_segments` (final segments) + RPCs |
| `transcript-worker` | TypeScript | `transcript-worker/` | Claims meetings idempotently, uploads artifacts to GCS, generates MoM via an OpenAI-compatible LLM, marks COMPLETED |
| Google Cloud | — | infra | Cloud Run (+GPU), Pub/Sub, GCS, Artifact Registry, Secret Manager |

## Identity model

`meeting_id` is the JVB transcription session id: the value Jicofo substitutes
into `jicofo.transcription.url-template` for `{{MEETING_ID}}`. It is an opaque
TEXT (the Jitsi conference meeting id) and is **not** `meeting_sessions.id` and
**not** `mtb_id`. The proxy writes `mtb_id` as NULL (it never learns the MTB).
Reconciliation is now implemented as a lazy join-on-time-window, in the
`get_mtb_transcripts` RPC below — not yet live, see that entry.

## Data flow, in detail

1. **Start.** A user clicks *Start meeting* in `main/` → `jitsi-frontend`
   MeetingPage polls `POST /start-jitsi` (existing `jitsi-activation-backend`)
   and joins `meet.vmtb.in/<room>`. JVB begins transcription (see
   `docs/JITSI_TRANSCRIPTION_CONFIG.md` for the JVB-side wiring) and opens
   `ws://<proxy>/transcribe?sessionId={{MEETING_ID}}&sendBack=true`.

2. **Real time.** JVB sends `start`/`media` events. The proxy creates one
   OutgoingConnection per participant tag (own Opus decoder + own STT
   connection), decodes to mono PCM16 @ 16 kHz, and forwards in 60 ms chunks.
   `stt-service` transcribes with a committed-prefix policy: it emits
   `partial` for the unstable tail and `final` for committed, non-overlapping
   segments. The proxy persists **only `final` segments** to Supabase and, when
   `sendBack=true`, echoes results to JVB for captions.

3. **Failure isolation.** STT / Supabase / Pub/Sub failures are logged and
   swallowed by the proxy — transcription degrades but never breaks the
   meeting. No raw audio is ever stored; audio exists only in memory.

4. **End of meeting.** JVB closes the WebSocket. The proxy ensures the
   `meeting_transcripts` row exists (PENDING), then publishes
   `meeting.completed {meeting_id, mtb_id:null}` to Pub/Sub.

5. **Post-processing.** `transcript-worker` (triggered by the Pub/Sub push
   subscription) atomically claims the meeting (`PENDING → PROCESSING`, or
   reclaims a `PROCESSING` row whose lease expired — see *Status machine*),
   reads the ordered segments, uploads `transcript-v1.json`/`.txt` to
   `gs://<bucket>/meetings/<meeting_id>/transcript/`, optionally generates MoM
   via LLM, then marks `COMPLETED` with the object key and MoM. Failures are
   recorded as `FAILED` and acked; only infra failures nack for redelivery.

## Status machine

```
                proxy (ensure)         worker (claim)        worker
   (none) ──▶ PENDING ────────────▶ PROCESSING ──────────▶ COMPLETED
                                        │  ▲
                                        │  └── lease expired: reclaim (attempts+1)
                                        └─(error / attempts exhausted)──▶ FAILED
```

- `ensure_meeting_transcript` — idempotent insert (proxy)
- `claim_meeting_transcript` — atomic PENDING→PROCESSING lock, **or**
  PROCESSING with an **expired lease** (worker)
- `complete_meeting_transcript` — PROCESSING→COMPLETED (worker)
- `fail_meeting_transcript` — PROCESSING→FAILED (worker)

All transitions are single-source-of-truth RPCs, so the proxy and worker can
never disagree about a meeting's state.

**Lease and attempts** (`main/supabase/migrations/20261125_meeting_transcript_lease.sql`):

A worker can die between claim and complete/fail — Cloud Run instance
replacement, a request timeout, OOM, or a deploy landing mid-request. Before
the lease, `claim` only accepted `PENDING`, so that row stayed `PROCESSING`
forever: every Pub/Sub redelivery got "no row" back, was **acked** as
"already processed", and the minutes were never produced.

- `claim_meeting_transcript` now also accepts a `PROCESSING` row whose
  `claimed_at` is older than the lease (600 s — above the worker's 600 s
  Cloud Run request timeout). Each claim stamps a fresh `claimed_at`, bumps
  `attempts`, and returns the row as a **claim token**.
- `complete_meeting_transcript` / `fail_meeting_transcript` take that token
  (`p_claimed_at`) and only act when it still matches, so a worker presumed
  dead cannot overwrite a newer attempt's result.
- After `meeting_transcript_max_attempts()` (3) claims, `claim` marks the row
  `FAILED` with a clear message instead of retrying forever.

Reclaiming needs a delivery that arrives **after** the lease expires, so a
refused claim is split by the row's status:

- `COMPLETED` / `FAILED` / no row → ack (200).
- still `PROCESSING` (another delivery's live lease) → **503, not acked**. If
  that worker died, this message is the only thing left that can reclaim the
  job. The subscription's retry backoff (60–600 s, 10 attempts, about 1 h —
  `.github/workflows/deploy-transcript-worker.yml`) outlasts the lease, so a
  later retry reclaims it. Without that backoff the retries all land inside the
  lease and the message is dead-lettered instead.

So the row ends `COMPLETED` or `FAILED` instead of staying in `PROCESSING`, as
long as the subscription carries that retry policy.

Rollout: apply the migration first (`p_claimed_at` defaults to NULL, so the
worker already deployed keeps completing jobs), then deploy the worker via its
workflow, which also updates the subscription. Follow-up once that is live:
make `p_claimed_at` required.

Scenario tests: `main/supabase/tests/meeting_transcript_lease_test.sql`. Run
them against a throwaway local Postgres (steps in its header), never the
linked production project.

**`get_mtb_transcripts(p_mtb_id UUID)`** (`SECURITY DEFINER`, read side,
`main/supabase/migrations/20260924_get_mtb_transcripts_session_link.sql`) —
the read RPC behind `main/`'s Meeting History UI (`useMeetingHistory`,
`MeetingDetail.tsx`). Gates on owner-or-member of `p_mtb_id` (MTB owners
aren't in `mtb_members`, so both are checked); this replaces an earlier
version of the function that had no access gate at all and returned any
MTB's transcripts to any authenticated caller who guessed the UUID. On each
call it first auto-links any still-NULL `mtb_id` transcript to this MTB by
matching `meeting_transcripts.started_at` against that MTB's
`meeting_sessions` window (session start − 5 min through session end + 60
min, nearest match), then returns every row now linked to `p_mtb_id`
including `session_id` (the matched `meeting_sessions.id`, since
`meeting_id` is the opaque JVB id and never equals it) so the frontend can
join without guessing. **Not yet applied to the live database** (last
checked 2026-09-25 against project `gwvqxetjheveelqrkjhg` — the file exists
in this repo but `list_migrations` doesn't show it; until it's applied, the
Meeting History UI still gets zero rows back and the old, ungated version of
this RPC — if it's the one actually live — remains in effect.

## Meeting session liveness (issue #67)

`meeting_sessions.status` only stores `active` or `ended`. The third real
state — **stale**, every tab gone without a clean leave — used to be stored
nowhere, so each reader rebuilt it with its own rule (2-minute cut-offs in
`main/`, 3-minute in the worker and the reaper, none at all on the meeting
detail page). Three consequences, all real: a ghost row showing "Meeting in
progress" forever, screens that disagreed, and — because the whole room shares
one row — **any** participant's leave setting `status='ended'` for everyone,
after which a late joiner inserted a *second* session row for the same room
and the history split in two.

Defined once, in `main/supabase/migrations/20261128_issue67_meeting_session_liveness.sql`:

- **`public.meeting_session_status`** — `meeting_sessions` plus
  `effective_status` = `live` / `stale` / `ended`, from one 3-minute
  cut-off (6 missed heartbeats at a 30 s interval). Every reader that can
  reach PostgREST reads it: `useActiveMeeting`, `MeetingDetail`,
  `useMeetingHistory`, and jitsi-frontend's join-or-create. The two money
  paths — transcript-worker's `hasActiveSession` and the backend's
  `has_active_meeting` — keep their own visible predicate (a browser
  heartbeat is a hint, not proof, wherever it drives a billable VM) but with
  the *same* constant: `VM_ACTIVE_GRACE_MINUTES` / `VM_HEARTBEAT_GRACE_MINUTES`,
  both 3, both documented as pointing here.

- **The session is only ever ended by the server.** On leave a browser
  closes its own `meeting_participants` row (`left_at`) and stops its
  heartbeats — nothing else. It cannot prove the room is empty (participant
  rows only exist for people who bound a ticket), so letting it end the
  session is exactly what made one person's leave kill the meeting for
  everyone. `_expire_stale_meeting_sessions()` closes it once the heartbeats
  stop, within the same 3-minute grace the VM guards already wait out.
  `meeting_participants.last_heartbeat` (new column, refreshed every 30 s by
  the browser that owns the row) is what lets the reaper tell a live tab
  from a dead one.

- **`public._expire_stale_meeting_sessions()`** — the server-side reaper. It
  ends sessions whose freshest heartbeat is older than the cut-off, stamps
  `ended_at` at the last heartbeat, recomputes `total_duration_seconds` and
  closes the participant rows left open (`left_reason = 'stale'`). It is run
  once by the migration (which repairs the known ghost) and then piggy-backed
  on calls that already happen — every browser heartbeat (trigger) and every
  `get_mtb_transcripts` read (the RPC behind the history and detail pages) —
  instead of adding `pg_cron` or a Cloud Scheduler job. Same trick as
  `_expire_stale_runs` for case runs.

Rollout order: apply the migration **before** deploying jitsi-frontend and
`main/`. Both now read `meeting_session_status`; until the view exists those
queries fail and join-or-create falls through to inserting a new session row.

Lifecycle:

```
 [*] ── first participant joins (row inserted) ──▶ active
        active ── heartbeat every 30 s (session + own participant row) ──▶ active
        active ── a participant leaves ──▶ that row gets left_at; session unchanged
        active ── every tab gone > 3 min ──▶ stale ──▶ reaper ──▶ ended
```

## Storage

- **Supabase** holds the live segment table (used by realtime/UI) and the
  meeting-level row with the GCS pointer + MoM.
- **GCS** holds the canonical, versioned artifacts:
  `meetings/<meeting_id>/transcript/transcript-v{version}.{json,txt}`.

## Environment variables (all 3 services)

### `opus-transcriber-proxy`

| Var | Default | Purpose |
|---|---|---|
| `HOST` / `PORT` | `0.0.0.0` / `8080` | Bind |
| `LOG_LEVEL` | `info` | pino log level |
| `PROVIDER` | `self-hosted` | `self-hosted` or `dummy` (offline/local-dev provider) |
| `STT_WS_URL` | — | WS URL of `stt-service` (required for `self-hosted`) |
| `STT_SAMPLE_RATE` | `16000` | PCM sample rate sent to STT |
| `STT_CHUNK_MS` | `60` | ms of PCM buffered before forwarding |
| `STT_USE_ID_TOKEN` | `false` | Attach a Google ID token to the STT WS connection (for a non-public STT deploy) |
| `STT_DRAIN_TIMEOUT_MS` | `10000` | Max wait for the STT end-of-stream flush on meeting close |
| `STT_WARM_INTERVAL_MS` | `120000` | Authenticated `GET /ready` pings while a session is open (keeps the scale-to-zero STT instance warm). `0` disables |
| `PERSISTENCE` | `supabase` | `supabase` or `none` |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | — | Required when `PERSISTENCE=supabase` |
| `GCP_PROJECT_ID`, `PUBSUB_TOPIC` | — | For publishing `meeting.completed` |
| `PUBSUB_EMULATOR_HOST` | — | Local Pub/Sub emulator override |
| `MAX_SESSION_ID_LENGTH` | `128` | Session id length guard |

### `stt-service`

| Var | Default | Purpose |
|---|---|---|
| `STT_HOST` / `STT_PORT` | `0.0.0.0` / `9090` | Bind |
| `STT_LOG_LEVEL` | `info` | uvicorn log level |
| `STT_MODEL` | `medium` | Whisper model size — multilingual, required for Indian-language support; do not swap in `small.en` |
| `STT_LANGUAGE` | *(auto)* | Force a language code |
| `STT_BEAM_SIZE` | `1` | Beam size |
| `STT_SAMPLE_RATE` | `16000` | Expected PCM sample rate |
| `STT_CHUNK_SECONDS` | `0.3` | Min audio between transcription runs |
| `STT_MIN_COMMIT_WORDS` | `2` | Min words before committing a prefix |
| `STT_MAX_BUFFER_SECONDS` | `600` | Hard cap on in-memory audio buffer |
| `STT_MAX_RUN_GAP_SECONDS` | `5.0` | Max wall-clock gap forcing a transcription run |
| `STT_IDLE_TIMEOUT_SECONDS` | `300` | Close the WS after this many seconds of silence (`0` disables) — prevents an orphaned connection holding a billable GPU |
| `STT_DEVICE` | `auto` | `auto`/`cpu`/`cuda` |
| `STT_COMPUTE_TYPE` | `auto` | `auto` (→ float16 GPU / int8 CPU) / `float16` / `int8` / `float32` |

### `transcript-worker`

| Var | Default | Purpose |
|---|---|---|
| `HOST` / `PORT` | `0.0.0.0` / `8080` | Bind |
| `LOG_LEVEL` | `info` | pino level |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | — | Required |
| `GCS_BUCKET` | — | Required; transcript artifact bucket |
| `GCP_PROJECT_ID` | `""` | ADC project hint |
| `PUBSUB_PUSH_TOKEN` | `""` (disables auth) | Must match the push subscription's token |
| `LLM_PROVIDER` | `none` | `none`, `vertex` (production; Vertex AI Chat Completions + ADC, no API key), or an OpenAI-compatible provider name |
| `LLM_BASE_URL` | *(from provider)* | Vertex: `https://aiplatform.googleapis.com/v1/projects/{id}/locations/global/endpoints/openapi` when `GCP_PROJECT_ID` set; else AI Studio OpenAI-compatible URL |
| `LLM_API_KEY` | — | Only for non-vertex providers (Vertex uses ADC / `roles/aiplatform.user`) |
| `LLM_MODEL` | *(from provider)* | Vertex: `google/gemini-3.1-flash-lite` (cheapest stable Flash-Lite; `google/` prefix required on Vertex) |
| `VERTEX_LOCATION` | `global` | Vertex location in the base URL (global endpoint = same list price as regional) |
| `JITSI_ACTIVATOR_URL` | `""` (disabled) | After completing a meeting, POSTs `{url}/stop-jitsi` so the VM isn't left billing — see `docs/JITSI_VM_OPERATIONS.md`. The backend applies its own idle guards unless `force=true` is passed, so the worker's stop goes through the same decision as the reaper |
| `VM_STOP_MAX_WAIT_MS` | `240000` | Within one push delivery, how long the worker re-checks live-session heartbeats and retries `/stop-jitsi` (must stay under the Cloud Run request timeout, **600s**) |
| `VM_STOP_POLL_INTERVAL_MS` | `15000` | Delay between live-session rechecks / stop retries |

## Trade-offs and notes

- **One guarded stop decision.** The worker's `stopVmIfQuiet` and the scheduled
  `/reap-idle` both end at `POST /stop-jitsi`, which runs the same five guards
  (`evaluate_stop_guards` in `jitsi-activation-backend/main.py`) the reaper
  does. Every automatic stop therefore sees the same signals — waiting-room
  polls, heartbeats and VM traffic — instead of each stopper keeping its own
  view. A caller that genuinely means it passes `force=true`. The cost: right
  after a meeting the traffic guard still counts that meeting (and short
  meetings also trip the boot-grace / waiting-room guards), so the worker's
  stop is usually skipped and the reaper stops the VM instead — about
  `VM_IDLE_MINUTES` (10) plus up to one 30-min scheduler tick after the
  meeting, versus ~3–4 min before. On the `e2-medium` VM that is a few cents
  per meeting. It relies on the `vmtb-reap-idle` Cloud Scheduler job existing.
- **Only FINAL segments are stored** in Supabase — clean, non-duplicated
  utterance records; interim results live only in proxy memory.
- **Artifacts are generated post-meeting**, not during it, keeping the
  real-time path minimal.
- **MoM is best-effort** — LLM config is optional; meetings complete with a
  null MoM when no LLM is configured.
- **MVP scope**: `mtb_id` is written NULL by the proxy and only gets
  backfilled lazily per-MTB, on the first `get_mtb_transcripts` call for
  that MTB (not yet live — see that RPC above); JVB not run inside this
  repo; no realtime UI wiring yet (the segments table is already in the
  `supabase_realtime` publication for a future live-transcript feature).