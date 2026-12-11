-- Issue #93: deleting an account failed on foreign keys, and no user could
-- delete their own account (the web "Delete account" action and the
-- delete_account Edge Function added alongside this migration).
--
-- Why
-- ---
-- Most tables already cascade from auth.users, but four columns pointing
-- at auth.users were ON DELETE NO ACTION, and a fifth -- a Site Data
-- Coordinator's link to their clinician -- pointed at public.profiles(id),
-- which is deleted by the same account removal one step later:
--
--     case_follow_ups.created_by                     -> auth.users
--     case_document_redactions.created_by / removed_by -> auth.users
--     case_document_versions.created_by              -> auth.users
--     profiles.linked_clinician_id                   -> public.profiles
--
-- So one redacted document, one follow-up or one linked coordinator made
-- the delete transaction fail -- while the dashboard's audit log still
-- recorded a `user_deleted` entry (docs/LEGACY_AND_KNOWN_ISSUES.md, §5).
-- Observed live on 2026-09-27: an account with 7 redaction rows survived
-- its own deletion event.
--
-- What this does
--   1. Re-points those five foreign keys at ON DELETE SET NULL, and makes
--      the columns nullable (they already were; restated so the intent is
--      in one place). Attribution of a redaction/follow-up/version is
--      history, so the row is kept and the actor is blanked rather than
--      the row being deleted with the account.
--   2. `profiles_linked_clinician_id_role_check` required every Site Data
--      Coordinator to hold a non-null link. With the FK now SET NULL, the
--      clinician's own delete would immediately violate that check on the
--      surviving coordinator row -- so the check now only constrains the
--      other direction (a non-coordinator may not hold a link). Losing a
--      link cannot grant anything: effective_owner_id() falls back to the
--      row's own id, and registration (verify_whatsapp_otp) still refuses
--      to create a coordinator without one.
--   3. profiles_guard_identity_columns() froze linked_clinician_id forever
--      once registration completed, which also rejected the SET NULL above
--      (a referential action fires row triggers on the referencing table,
--      and GoTrue does not connect as one of the server roles the guard
--      lists). The guard now allows a link to be *lost* -- OLD not null ->
--      NEW null -- and nothing else: gaining a link, or changing role,
--      stays as frozen as before.
--   4. public.auth_audit_logs -- the table the `user_deleted` entry is
--      written to by the delete_account Edge Function. It did not exist in
--      the database (only as a reference in the docs), so the audit write
--      had nowhere to go. Deliberately has no FK to auth.users: the row is
--      written *after* the user row is gone, and an audit trail that is
--      deleted with the account it describes is not an audit trail.
--      RLS on with zero policies, no client grants: service-role writes
--      only.
--
-- Paired client/function changes (same commit): delete_account Edge
-- Function, "Delete account" in the profile modal (main/src/components).
--
-- Rollback: rollbacks/20261211_issue93_account_deletion_foreign_keys_rollback.sql

-- ---------------------------------------------------------------------------
-- 1. The five blocking foreign keys -> ON DELETE SET NULL
-- ---------------------------------------------------------------------------
-- Resolved through pg_constraint rather than by hard-coded constraint
-- names: these were created partly inline (`REFERENCES auth.users(id)`),
-- so the live names are the PostgreSQL defaults, and a name that no longer
-- matched would have silently left the original NO ACTION constraint in
-- place next to a second one.

DO $$
DECLARE
    v_pair  RECORD;
    v_con   RECORD;
    v_found BOOLEAN;
BEGIN
    FOR v_pair IN
        SELECT * FROM (VALUES
            ('case_follow_ups',          'created_by',          'auth.users'),
            ('case_document_redactions', 'created_by',          'auth.users'),
            ('case_document_redactions', 'removed_by',          'auth.users'),
            ('case_document_versions',   'created_by',          'auth.users'),
            ('profiles',                 'linked_clinician_id', 'public.profiles')
        ) AS t(tbl, col, reftbl)
    LOOP
        v_found := false;

        FOR v_con IN
            SELECT c.conname
            FROM pg_constraint c
            WHERE c.contype = 'f'
              AND c.conrelid = format('public.%I', v_pair.tbl)::regclass
              AND c.confrelid = v_pair.reftbl::regclass
              AND c.conkey = ARRAY(
                    SELECT a.attnum FROM pg_attribute a
                    WHERE a.attrelid = c.conrelid AND a.attname = v_pair.col
                  )::smallint[]
        LOOP
            EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I',
                           v_pair.tbl, v_con.conname);
            EXECUTE format(
                'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s ON DELETE SET NULL',
                v_pair.tbl, v_con.conname, v_pair.col, v_pair.reftbl);
            v_found := true;
        END LOOP;

        IF NOT v_found THEN
            RAISE EXCEPTION 'issue #93: no foreign key found on public.%(%) -> %',
                            v_pair.tbl, v_pair.col, v_pair.reftbl;
        END IF;
    END LOOP;
END $$;

-- Belt and braces: SET NULL requires a nullable column.
ALTER TABLE public.case_follow_ups          ALTER COLUMN created_by    DROP NOT NULL;
ALTER TABLE public.case_document_redactions ALTER COLUMN created_by    DROP NOT NULL;
ALTER TABLE public.case_document_redactions ALTER COLUMN removed_by    DROP NOT NULL;
ALTER TABLE public.case_document_versions   ALTER COLUMN created_by    DROP NOT NULL;
ALTER TABLE public.profiles                 ALTER COLUMN linked_clinician_id DROP NOT NULL;

COMMENT ON COLUMN public.case_follow_ups.created_by IS
  'Author of the follow-up. ON DELETE SET NULL (issue #93): kept as history when the account is deleted.';
COMMENT ON COLUMN public.case_document_redactions.created_by IS
  'Who drew the region. ON DELETE SET NULL (issue #93): kept as history when the account is deleted.';
COMMENT ON COLUMN public.case_document_redactions.removed_by IS
  'Who removed the region. ON DELETE SET NULL (issue #93): kept as history when the account is deleted.';
COMMENT ON COLUMN public.case_document_versions.created_by IS
  'Who saved the version. ON DELETE SET NULL (issue #93): kept as history when the account is deleted.';
COMMENT ON COLUMN public.profiles.linked_clinician_id IS
  'The clinician a Site Data Coordinator acts for. ON DELETE SET NULL (issue #93): when the clinician''s account is deleted the coordinator survives, unlinked.';

-- ---------------------------------------------------------------------------
-- 2. The check that made the SET NULL above impossible
-- ---------------------------------------------------------------------------
-- Original (20260927_profiles_access_role.sql):
--   (role = 'site_data_coordinator' AND linked_clinician_id IS NOT NULL)
--   OR (role <> 'site_data_coordinator' AND linked_clinician_id IS NULL)
-- The first branch is what rejected the surviving coordinator row the
-- moment its clinician was deleted.

ALTER TABLE public.profiles
    DROP CONSTRAINT IF EXISTS profiles_linked_clinician_id_role_check;

ALTER TABLE public.profiles
    ADD CONSTRAINT profiles_linked_clinician_id_role_check
    CHECK (
        role = 'site_data_coordinator'
        OR (role <> 'site_data_coordinator' AND linked_clinician_id IS NULL)
    );

COMMENT ON CONSTRAINT profiles_linked_clinician_id_role_check ON public.profiles IS
  'A non-coordinator may never hold a link. A coordinator may now hold a NULL link (issue #93): that is what a coordinator whose clinician deleted their account looks like. Registration still refuses to create a coordinator without one.';

-- ---------------------------------------------------------------------------
-- 3. The identity guard: allow losing a link, nothing else
-- ---------------------------------------------------------------------------
-- Body copied from 20261003_profiles_identity_server_owned.sql; only the
-- two linked_clinician_id comparisons changed (v_is_unlink).

CREATE OR REPLACE FUNCTION public.profiles_guard_identity_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    -- The roles PostgREST and the Edge Functions connect as. Anything else
    -- is a browser session.
    v_is_server BOOLEAN := current_user IN ('service_role', 'postgres', 'supabase_admin');
    -- Issue #93: the one link change that is always allowed. A link can only
    -- ever be lost through this path -- when the clinician's account is
    -- deleted and the FK above sets it NULL. Losing it drops the row to its
    -- own id (effective_owner_id()), so it cannot grant anything; gaining a
    -- link, and every other change, stays exactly as frozen as before.
    v_is_unlink  BOOLEAN := TG_OP = 'UPDATE'
                        AND OLD.linked_clinician_id IS NOT NULL
                        AND NEW.linked_clinician_id IS NULL;
BEGIN
    IF NOT v_is_server THEN
        IF TG_OP = 'INSERT' THEN
            -- A client may create its own profile row, but never arrive
            -- pre-verified or pre-linked. These are forced rather than
            -- rejected because the legitimate signup upserts do not set them
            -- at all, so forcing keeps those paths working while making a
            -- crafted payload inert. The values match the column defaults and
            -- satisfy profiles_linked_clinician_id_role_check (a clinician
            -- must have a NULL link).
            NEW.role := 'clinician';
            NEW.linked_clinician_id := NULL;
            NEW.whatsapp_verified := false;
            NEW.whatsapp_number := NULL;
            RETURN NEW;
        END IF;

        IF NEW.role              IS DISTINCT FROM OLD.role
        OR (NEW.linked_clinician_id IS DISTINCT FROM OLD.linked_clinician_id AND NOT v_is_unlink)
        OR NEW.whatsapp_verified IS DISTINCT FROM OLD.whatsapp_verified
        OR NEW.whatsapp_number   IS DISTINCT FROM OLD.whatsapp_number THEN
            RAISE EXCEPTION
                'profiles: role, linked_clinician_id, whatsapp_number and whatsapp_verified are set server-side only'
                USING ERRCODE = '42501';
        END IF;

        RETURN NEW;
    END IF;

    -- Server-side writers: keep the guarantee the previous trigger provided,
    -- that registration fixes the account's role for good. verify_whatsapp_otp
    -- sets role/linked_clinician_id in the same upsert that first flips
    -- whatsapp_verified to true, so OLD.whatsapp_verified is still false at
    -- that point and this does not block it. A later WhatsApp-number change
    -- sends no role, so it does not trip either. v_is_unlink is the one
    -- exception (see above): it must pass even under GoTrue's role, which is
    -- not in the server list.
    IF TG_OP = 'UPDATE' AND OLD.whatsapp_verified IS TRUE THEN
        IF NEW.role IS DISTINCT FROM OLD.role THEN
            RAISE EXCEPTION 'role cannot be changed once registration is complete';
        END IF;
        IF NEW.linked_clinician_id IS DISTINCT FROM OLD.linked_clinician_id
           AND NOT v_is_unlink THEN
            RAISE EXCEPTION 'linked_clinician_id cannot be changed once registration is complete';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.profiles_guard_identity_columns() IS
    'Keeps role, linked_clinician_id, whatsapp_number and whatsapp_verified server-owned: forced to safe values on a client INSERT, rejected on a client UPDATE, and role/link still frozen once whatsapp_verified is true -- except that a link may be lost, never gained (issue #93: the FK SET NULL when the linked clinician deletes their account). Must stay SECURITY INVOKER so current_user is the caller.';

-- ---------------------------------------------------------------------------
-- 4. The audit table
-- ---------------------------------------------------------------------------
-- Written by the delete_account Edge Function *after* the delete succeeds,
-- so an entry can never claim a deletion that did not happen -- which is
-- the whole finding in docs/LEGACY_AND_KNOWN_ISSUES.md, §5.

CREATE TABLE IF NOT EXISTS public.auth_audit_logs (
    id         uuid        NOT NULL DEFAULT gen_random_uuid(),
    user_id    uuid,
    action     text        NOT NULL,
    metadata   jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT auth_audit_logs_pkey PRIMARY KEY (id)
);

COMMENT ON TABLE public.auth_audit_logs IS
  'Audit trail of auth-level events (issue #93), written by Edge Functions with the service role. No FK to auth.users on purpose: rows are written after the user row is gone and must outlive it. RLS on with zero policies and no client grants -- service_role only.';
COMMENT ON COLUMN public.auth_audit_logs.user_id IS
  'The auth.users id the event concerns. Not a foreign key: for user_deleted it is written after that row no longer exists.';
COMMENT ON COLUMN public.auth_audit_logs.action IS
  'Event name. Currently only user_deleted.';
COMMENT ON COLUMN public.auth_audit_logs.metadata IS
  'Event details (counts of transferred cases, S3 files removed, ...). No PII beyond the user_id column.';

ALTER TABLE public.auth_audit_logs ENABLE ROW LEVEL SECURITY;

-- No policies on purpose: RLS on + zero policies means anon and
-- authenticated read nothing and write nothing, and the explicit revokes
-- below take away the table grants Supabase's default privileges hand out
-- to every new table.
REVOKE ALL ON public.auth_audit_logs FROM anon, authenticated;
GRANT  ALL ON public.auth_audit_logs TO service_role;
