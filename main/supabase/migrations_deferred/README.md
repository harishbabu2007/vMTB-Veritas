# Deferred migrations

Files here are **intentionally not inside `../migrations/`** so `supabase
db push` / the Supabase CLI / `mcp__supabase__apply_migration` never picks
them up automatically. Each one is a real, ready-to-run migration for a
security tightening that's been deliberately postponed — see
`docs/LEGACY_AND_KNOWN_ISSUES.md` for why each one is here and what
triggers actually applying it.

## How to apply one when its time comes

1. Do whatever prerequisite the file's header comment says (e.g. pull a
   secret, set a Lambda env var).
2. Copy it into `../migrations/` with a fresh `YYYYMMDD_` prefix (today's
   date, not the original filename's date — it needs to sort after
   everything already applied).
3. Apply it the normal way (`mcp__supabase__apply_migration` or
   `supabase db push`).
4. Delete it from this folder and update the `docs/LEGACY_AND_KNOWN_ISSUES.md`
   entry that pointed to it.

## Contents

- _(empty — `lock_down_manual_redaction_tables.sql` was folded into
  `../migrations/20261015_redaction_tables_rls_grants.sql` and
  `../migrations/20261209_issue90_pipeline_rpcs_service_role.sql` when the
  prerequisite landed: the three document Lambdas moved to
  `SUPABASE_SERVICE_ROLE_KEY`, issue #90. Its case_pipeline_runs owner-read
  policy lives in the 20261209 file.)_
