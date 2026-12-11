# Legacy Code, Dead Paths, and Known Issues

A catalog of "here be dragons" — things that look like they should be
refactored, consolidated, or fixed, but shouldn't be touched without reading
this first (either because they're intentionally kept as-is, or because
fixing them is a real decision someone needs to make, not a drive-by cleanup).

## Do not touch: legacy voice-dictation pipeline

`main/src/services/voiceTranscriptionService.ts` and
`main/src/components/VoiceRecorder.tsx` are **intentionally kept as-is** and
are unrelated to the meeting-transcription pipeline
(`docs/MEETING_TRANSCRIPTION_PIPELINE.md`) — it's used for dictating case
opinions/comments/questions, not meetings. Do not refactor or "consolidate"
it with the meeting pipeline. Layout around it is done from outside: e.g.
step 2's labelled Dictate button is a wrapper (`.dictate-control` in
`src/index.css`) that restyles the recorder's idle mic button without editing
the component, so its accessible name is still "Start voice recording".

Its flow: insert a `speech_transcriptions` row (`pending`) → POST to
`VMTB-presignedURLs-audio` for an S3 presigned PUT → PUT the raw
`audio/webm` blob to S3 (bucket `vmtb-bedrock-qwen-bucket-v2`, `recordings/`
prefix) → POST to `VMTB-Transcribe-Audio`/
`VMTB-Trigger-transcribe-audio-lambda-function` → poll
`speech_transcriptions` every 3s (10 min timeout) until `completed`/`failed`.
`speech_transcriptions` itself is **not present in either tracked migration
file** — it exists only in the live database, so its schema isn't visible
in this repo (see `docs/DATABASE_SCHEMA.md`).

**Its real `status` lifecycle (recorded 2026-11-23, issue #73).** The live
CHECK constraint accepts six values, but only **three** are ever written:
`pending` (by `voiceTranscriptionService.ts`, which never updates the row
itself — it only inserts and then polls), and the two terminal states
`completed` / `failed` (written by the transcribe Lambda, which is not in this
repo; inferred from the poll loop plus the CHECK). `uploading`, `uploaded` and
`processing` are never written by any code here or in the live project — they
are leftovers from an earlier, more granular design. **Do not narrow the
CHECK.** It is shared live state with a Lambda this repo can't see, so
narrowing it could reject a write from outside the repo, and none of the three
unused values can cause a bug: the client treats anything that is not
`completed`/`failed` as "still pending".

Call sites (`TranscriptionSource` type): `step2` (case creation),
`general_opinion`, `question`, `answer`, `reply`.

## Columns nothing writes (reserved, not dead)

Values a schema allows that no code ever writes. Recorded rather than removed,
so the next person changing this area knows the constraint is a decision, not
an oversight (issue #73, section 6).

- **`feedback.status` — reserved.** The CHECK allows `pending`, `reviewed`,
  `resolved` and `dismissed`, and there is even an index on it
  (`idx_feedback_status`, `20260801155807_remote_schema.sql`), but the app
  only ever **inserts** feedback: `Layout.tsx`'s `handleSendFeedback` writes
  `{ user_id, content }` and lets `status` take its `pending` default. Nothing
  reads it, nothing updates it, and there is no triage UI. **Decision: keep the
  column, keep the CHECK, keep the index; do not narrow it and do not build a
  triage view as drive-by cleanup.** A minimal triage view would be a small,
  self-contained feature if the maintainers want one — a read of
  `feedback` ordered by `created_at`, a `status` control per row calling
  `update`, and a rule that the update is owner-or-admin — but that is a
  product decision (who reviews feedback?) rather than cleanup, so it is left
  open here instead of guessed at. Inserting an explicit
  `status: 'pending'` instead of relying on the default would also be
  reasonable, and is equally unnecessary today.

## Dead / unused code paths

- **`AuthContext.tsx` legacy methods** — `login` (plain
  `supabase.auth.signUp`/`signInWithPassword`), `signup` (native Supabase
  signup), `sendPhoneOtp`/`verifyPhoneOtp` (native SMS OTP), and
  `requestPasswordReset` (native email reset link) are all exported but no
  page currently calls them — every real flow goes through Google OAuth or
  WhatsApp OTP instead (see `docs/AUTH_AND_NOTIFICATIONS.md`). Not
  unreachable, just unused; a candidate for removal if confirmed dead for
  good, but flagged rather than removed here.
- **`CheckYourEmail.tsx` (`main/src/pages/`)** — not imported by
  `App.tsx` or any other file and has no route, so it can't be reached. Its
  "Try again" button does a full-page `window.location.href = '/'`
  navigation; if the page is ever wired up, use `navigate('/')` instead.
- **`MeetingService` (`main/src/services/meeting.ts`)** — a
  `WAITING → FIRST_READY → OPENED` polling state machine against
  `jitsi-activation-backend`, instantiated in `MTBDetail.tsx`
  (`meetingServiceRef`) but never actually invoked — the real "Start
  Meeting" button `window.open()`s `VITE_SERVER_LOADER_URL` directly instead.
  See `docs/CASE_AND_MTB_WORKFLOW.md`.
- **`opinion_answers` table** — defined in the schema, but no app code
  found that reads or writes it. `case_opinions` (with its own `parent_id`
  self-reference) appears to be the table actually used for question
  answers and replies. See `docs/DATABASE_SCHEMA.md`.
- **`case_documents.mime_type`** — `CasesContext.tsx` reads a `mime_type`
  column off `case_documents` that does not exist in the migration schema
  (only `type` does) — this read is always `undefined`. Likely a latent,
  harmless bug rather than a real feature gap.
- **`NewCaseStep2_backup.tsx`** — a stale backup copy under
  `main/src/pages/`, not routed anywhere. Safe to ignore; a candidate for
  deletion whenever someone wants to clean up; it still holds raw palette
  colours and is skipped by `npm run check:theme`. (`NewCaseStep1_backup.tsx`
  and `ReviewCase_backup.tsx`, previously listed here, are no longer present
  — confirmed gone as of 2026-09-25, alongside `ReviewCase.tsx` itself when
  the case creation wizard collapsed from 3 steps to 2, see
  `docs/CASE_AND_MTB_WORKFLOW.md`.) `main/src/components/Reports.tsx.backup`
  is a `.backup` copy of `Reports.tsx`, likewise dead.
- **Theme gaps left on purpose (2026-09-21).** (1) `VoiceRecorder.css` is
  light-only (pale blue gradient bar, light error box, hardcoded greys) and
  `VoiceRecorder.tsx` has `BAR_COLOR = '#4A90E2'`. Both belong to the
  do-not-touch dictation component above, so they were left byte-identical
  and dark mode is adapted from outside: the `:root.dark .voice-recorder-*`
  rules in `src/index.css` (next to `.dictate-control`) recolour the bar,
  buttons, timer and spinner. Both files are skipped by `check:theme`; a new
  colour added to `VoiceRecorder.css` needs a matching dark override there.
  (2) White text on the brand-blue fill (`--color-primary-solid`, `#4A90E2`)
  is 3.3:1 in light mode — AA only for large text. Kept as the brand colour;
  `check:theme` lists it as a known exception. Darkening that one token fixes
  it.
- **Orphaned AWS API Gateway integrations** — `VMTB-Audio-Transcribe`,
  `TEST-PP-OCRv5`, `ocr-demo` have integrations with no route attached,
  pointing at functions that no longer exist. Harmless clutter. Two routes
  are confirmed dead with their Lambdas deleted: `POST /anonymize` →
  `VMTB-CALL-ECS4ANO-V2` (a pre-GCP-PaddleOCR ECS-based anonymizer) and
  `POST /test-pp-ocr` → `TEST-LAMBDA-OCRv5`. See
  `docs/DOCUMENT_AI_PIPELINE.md`.
- **`VMTB-BEDROCK-DOCKER-US-V1`** (`us-east-1`) — confirmed dead/legacy, an
  early monolithic predecessor to today's split document-AI pipeline. See
  the security finding below.

- **Superseded by the pipeline-run redesign (2026-09-17):**
  `increment_summary_regeneration_count` (replaced by `start_regeneration`),
  the Reports page's direct `POST /delete-reports` call and
  `triggerReprocessing` (removed), and the never-applied
  `case_document_edit_sessions` migration (deleted).

## Security findings (standing, not fixed as part of any doc pass)

- **RLS is disabled on most Postgres tables** (originally counted as 16 of
  19; `profiles` has since been found enabled live, and `case_opinions`/
  `case_questions`/`mtbs`/`mtb_cases` were deliberately enabled 2026-09-27
  for the new account-roles restrictions — see `docs/DATABASE_SCHEMA.md`,
  other tables not re-checked) — access control on everything else is still
  enforced almost entirely in application code, not the database. Full
  per-table breakdown: `docs/DATABASE_SCHEMA.md`.
- **RESOLVED 2026-09-27 — `verify_whatsapp_otp`'s deployed version was stale
  relative to the repo.** The live copy (v19, last updated 2026-09-18) never
  read the `role`/`linked_clinician_id` signup fields, so every Site Data
  Coordinator / MTB Expert signup silently persisted as `role = 'clinician'`
  while the function returned `200 {success:true}`. Redeployed as v21 and
  verified by fetching the live source back. Kept here as the reference case
  for the class of bug: **an Edge Function edit changes nothing until it is
  explicitly deployed, and nothing in this repo detects the gap.** Detail:
  "WhatsApp OTP" in `docs/AUTH_AND_NOTIFICATIONS.md`.
- **RESOLVED 2026-09-28 — production `send_whatsapp_otp` had no OTP rate
  limit.** The per-phone throttle (60-second cooldown, max 5 sends per 15
  minutes, HTTP 429) existed in the repo but had never been deployed; live was
  still v2, byte-identical apart from that block, so OTP sending was
  unthrottled. Deployed as v3. Same root cause as the `verify_whatsapp_otp`
  case above: a repo-only Edge Function change is not live until deployed.
- **RESOLVED 2026-12-11 (issue #93) — deleting a user could silently fail
  while the audit log said it succeeded.** Most tables cascade from
  `auth.users`, but `case_document_redactions` (`created_by`/`removed_by`),
  `case_document_versions.created_by`, `case_follow_ups.created_by` and
  `profiles.linked_clinician_id` were `NO ACTION`, so any account that has
  edited or redacted a document cannot be deleted — the delete transaction
  fails, yet an `auth_audit_logs` `user_deleted` entry is still written.
  Observed live on 2026-09-27 (account with 7 redaction rows survived its own
  deletion event). `profiles_linked_clinician_id_fkey` is a second such
  blocker once a Site Data Coordinator is linked to that clinician. No app
  code deletes accounts, so this is dashboard-only — but don't trust the audit
  trail alone to confirm an account is gone.
  *Fixed by `supabase/migrations/20261211_issue93_account_deletion_foreign_keys.sql`:
  those five FKs are now `ON DELETE SET NULL`, `profiles_linked_clinician_id_role_check`
  and `profiles_guard_identity_columns()` were relaxed to accept a coordinator
  whose link is nulled (losing a link grants nothing; gaining one stays
  frozen), and `public.auth_audit_logs` — the table the entry was supposed to
  go to, which did not exist in the database — was created, service-role-only.
  Account deletion itself is now the `delete_account` Edge Function (JWT
  verified, shared cases/MTBs transferred to another member before the
  delete, S3 files purged, audit row written only after a successful delete)
  behind a typed-confirmation "Delete Account" in the profile modal. The old
  audit rows were written by the dashboard against a table that no longer
  exists in the public schema, so pre-2026-12-11 entries cannot be trusted —
  the same caveat as above, now historical.*
- **The onboarding tour-restart test helper is not granted to
  `authenticated`.** `onboarding_test_restart_if_new_sign_in()`
  (`20260919_onboarding_test_restart.sql`) fails with "permission denied for
  function" every time `OnboardingContext.load()` calls it; the call is
  wrapped in `.catch(() => undefined)`, so it fails silently and the
  `onboarding_test_restart` flag does nothing. Use a fresh account or the
  Settings "restart tour" action (which updates `profiles` directly) instead.
- **MTB Expert's meeting-start restriction is client-side only** — the
  Start/Join Meeting button is disabled until a meeting is already active,
  but the action itself is a raw `window.open()` with no Supabase call, so
  there's nothing server-side to enforce against (real enforcement would
  need a change to `jitsi-activation-backend`). A UX nudge, not a security
  boundary — deliberate, not an oversight. Detail: "Account roles" in
  `docs/CASE_AND_MTB_WORKFLOW.md`.
- **RLS is also off on the 3 tables added for the manual anonymization
  editor** (`case_document_redactions`, `case_document_versions`,
  `case_document_retention` — `main/supabase/migrations/20260914_manual_redaction_editor.sql`),
  deliberately, not by oversight: they were originally designed with RLS on
  and writes restricted to the service role (so the browser's anon key
  can't write a redaction/version row without the corresponding S3 write
  actually happening), but that requires pulling the Supabase service-role
  key into 2 Lambdas' env vars — deferred since this feature had no real
  users yet at the time. **Apply
  `main/supabase/migrations_deferred/lock_down_manual_redaction_tables.sql`
  (see that folder's README for the exact steps) before onboarding real
  users to this feature** — don't let this join the list above
  indefinitely.
- **The pipeline-run guarantees stop at RLS.** `case_pipeline_runs` also has
  RLS off, and the `pipeline_*` RPCs (`pipeline_write_summary`,
  `pipeline_fail`, `pipeline_mark_step`, …) are granted to `anon` because the
  Lambdas call them with the anon key — so anyone holding the public anon key
  and a run id could mark a run failed or write a summary for the current
  generation. The owner-facing RPCs do check ownership. The deferred
  lock-down migration now covers `case_pipeline_runs`; closing the `anon`
  grants needs the service-role key in the Lambdas (same prerequisite).
- **A live Supabase service-role JWT is committed in plaintext** in
  `main/supabase/migrations/20260801155807_remote_schema.sql` (lines 585,
  589, 593, inside three commented-out notification triggers), targeting
  project ref `togobilqdevoyijxrexc` — see the "Known issue" section at the
  bottom of `docs/DATABASE_SCHEMA.md` for the full detail, including the
  connection to the `VMTB-Amala`/`vMTB-Veritas` project-ID confusion that
  also shows up in `docs/LOCAL_DEVELOPMENT.md`. **This needs a human
  decision (rotate the key at minimum) — it's flagged here, not
  auto-remediated, per instruction to make doc-only changes.**
- **The live `get_mtb_transcripts` RPC has no access gate** (if the version
  actually deployed is the one that predates
  `main/supabase/migrations/20260924_get_mtb_transcripts_session_link.sql`):
  any authenticated caller who guesses an MTB's UUID can read all of its
  meeting transcripts/MoM. A fixed version (owner-or-member check) exists in
  that migration file, but as of 2026-09-25 it's **not applied** to the live
  database (`gwvqxetjheveelqrkjhg` — confirmed via `list_migrations`). Apply
  it to close this. Detail: `docs/MEETING_TRANSCRIPTION_PIPELINE.md`.
- **A plaintext LangSmith API key** sits in the dead
  `VMTB-BEDROCK-DOCKER-US-V1` Lambda's environment variables (`us-east-1`).
  Since that Lambda is confirmed dead, deleting it outright would remove
  the exposed secret with it — flagged for a human decision in
  `docs/CLOUD_INVENTORY.md`, not done here.
- **`cases` is in the Realtime publication while its RLS is off**
  (`20260929_realtime_cases_and_opinions.sql`, applied 2026-09-29). Any
  authenticated client can open a `postgres_changes` subscription on `cases`
  with no filter — or with another user's `owner_id` — and stream every case
  row live, `patient_name` included; the app's own `owner_id=eq.` filter is a
  delivery convenience, not a boundary. **No data is reachable this way that
  a direct REST `select *` on `cases` didn't already return** (same RLS gap,
  same blanket grants — the first bullet in this section), so this widens an
  existing hole into a live feed rather than opening a new one. It is
  tracked here as part of that standing `cases` RLS finding, not as a
  separate one. Note that enabling RLS on `cases` would *not* by itself fix
  the `patient_name` half: RLS filters rows, not columns, and Realtime
  always ships the raw base-table row — see "Realtime publication" in
  `docs/DATABASE_SCHEMA.md`.

## Known gap: no live case-detail updates for MTB members

A member viewing a case shared into their board (`ViewCase`, non-owner) gets
**no Realtime updates for the case row itself** — a new summary, a
verification, an archive or a patient-detail edit by the owner appears only
when they reload, refocus the window, or hit `MTBDetail`'s 30-second
interval (which runs only while some listed case is unverified).

This is deliberate, not an oversight. The obvious fix — subscribing members
to `cases` filtered by id — cannot be made safe: Realtime replays the raw
base-table row, so it bypasses `cases_viewer_safe` and delivers
`patient_name` to that member's browser, and RLS cannot mask a column. The
designed fix is **Broadcast-from-database**: a trigger on `cases` calling
`realtime.send()` with an authored, minimal payload (case id, generation,
status — never PII) to a per-case topic, with an RLS policy on
`realtime.messages` controlling who may join it. Both `realtime.send` and
`realtime.broadcast_changes` exist on the live project (verified
2026-09-29); `realtime.messages` has RLS enabled and **zero policies**, so
private topics are currently join-denied for everyone and that policy is the
first thing that work needs.

Deferred deliberately so the board-membership live-update work could land
and be verified first. Until it's built, the focus/interval refresh above is
the only freshness mechanism members have. Owners and their coordinators are
unaffected — `useCaseRunState` already polls their own case detail (4s while
a run is active, 30s idle, visibility-aware).

## Resolved incidents

- **RESOLVED 2026-10-22 — transcript-worker reprocessing loop + 401 storm
  (Oct 17–22, 2026).** One already-COMPLETED meeting
  (`e057eb54-517e-4fdf-b549-3172f8d7cf19`, completed 2026-10-17) was fully
  reprocessed on **every** Pub/Sub redelivery — 969 deliveries on 2026-10-22
  alone, each doing two GCS uploads, a Vertex LLM MoM call, and a
  `/stop-jitsi` POST that the backend rejected with 401. The 401s kept both
  Cloud Run services warm around the clock for days. Three causes stacked:

  1. **`claim_meeting_transcript` reports "no row" as a truthy object.**
     The LANGUAGE-sql `UPDATE … RETURNING *` function answers with a composite
     where every column is `NULL` when no PENDING row matched; PostgREST
     serializes that as `{"meeting_id": null, …}` — **truthy in JS**, so the
     store's `if (!data)` guard treated an unclaimed meeting as claimed and
     the worker's `if (!claimed)` saw a row. Fix (no SQL change — PostgREST
     will always serialize a NULL composite this way): `SupabaseStore.claim()`
     and `processMeeting()` now require `row.meeting_id` to be non-null.
  2. **The worker POSTed `/stop-jitsi` unauthenticated by design.** The
     deployed image (8208676, from `d9940f7`) called `client.getAccessToken()`
     on an `IdTokenClient` — that method lives on `OAuth2Client`, sees no
     `refresh_token`, and *always* throws "No refresh token or refresh handler
     callback is set."; the catch block then logged "proceeding without auth"
     and posted anyway. The correct call is `getRequestHeaders()` (local
     `6373d81`, later merged upstream as PR #59). Additionally the backend's
     `verify_google_id_token` swallowed every exception into a bare
     `return None`, so the loop was invisible in logs. Fixes: the token mint
     is now an injectable dep that **never posts without a token**, 4xx
     responses (except 408/429) are terminal instead of retried for the whole
     budget, and the backend logs verification failures and missing
     `WORKER_SERVICE_ACCOUNT`/`JITSI_ACTIVATOR_URL` config (once per process).
  3. **Nothing bounded redelivery.** The subscription had no dead-letter
     topic and `ack-deadline=60` (a single delivery legitimately runs up to
     ~4 min of live-session re-checks), so messages bounced mid-flight. The
     deploy workflow now sets `ack-deadline=300`, a
     `meeting-transcripts-dead-letter` topic, and `--max-delivery-attempts=5`.

  Also fixed as a contributing factor: the worker Dockerfile's runtime stage
  copied only `package.json`, so `npm ci` fell back to `npm install` and
  drifted pinned versions in the image (build stage already copied the
  lockfile; runtime stage now does too).

  Immediate mitigation (already applied): the backlog was drained and then
  `gcloud pubsub subscriptions seek meeting-transcripts-worker
  --time=2026-10-22T17:56:07Z` reset the subscription — zero deliveries and
  zero backend 401s afterwards.

## Stale documentation left in place (per user decision, flagged not edited)

Per-service `README.md` files were deliberately left untouched during this
documentation reorg (they stay in their own service directories rather than
moving into `docs/`). Two files in particular are known to be significantly
stale and are flagged here so nobody trusts them at face value:

- **`jitsi-frontend/README.md`** and **`jitsi-frontend/START_HERE.md`** —
  both reference a stale Render URL
  (`https://jitsi-activation-backend.onrender.com` — confirmed superseded by
  Cloud Run, see `docs/CLOUD_INVENTORY.md`), and both link to five
  documentation files (`QUICKSTART.md`, `INTEGRATION.md`, `CHECKLIST.md`,
  `PROJECT_SUMMARY.md`/`COMPLETE_OVERVIEW.md`, and a service-local
  `DEPLOYMENT.md`) that **do not exist anywhere in this repo**.
  `START_HERE.md` in particular is a one-time, AI-generated
  "project-completion report" (self-attributed to "GitHub Copilot"),
  vestigial scaffolding rather than living documentation.
- **`jitsi-frontend/LOCAL_DEV_SETUP.md`** — also references the same stale
  Render URL in its "switching to production" section, and a folder name
  (`Backend-jitsi-activation`) that doesn't match the actual
  `jitsi-activation-backend/` directory.
- **`main/README.md`** — claims the live site is
  `https://vmtb.3billionpairs.com/`, which per the project owner is
  currently accurate for the main app specifically, though other services'
  domains are in active flux during development — don't assume every other
  doc's domain references are equally current; check
  `docs/CLOUD_INVENTORY.md` first.

None of the above were edited as part of this reorg (per-service READMEs
were kept out of scope) — this entry exists so a reader hits the warning
before hitting the stale file.
