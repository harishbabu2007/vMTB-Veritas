-- Rollback for 20261211_issue93_account_deletion_foreign_keys.sql
--
-- Restores the pre-issue-#93 state:
--   1. the five foreign keys back to ON DELETE NO ACTION,
--   2. profiles_linked_clinician_id_role_check back to requiring every
--      Site Data Coordinator to hold a link,
--   3. profiles_guard_identity_columns() back to the body from
--      20261003_profiles_identity_server_owned.sql (any link change after
--      registration raises),
--   4. public.auth_audit_logs dropped.
-- Data is not restored: SET NULL has already blanked created_by / removed_by
-- / linked_clinician_id values, and those original user ids are gone with
-- the accounts they belonged to. Re-adding NO ACTION only affects deletes
-- that happen after this rollback.
--
-- The delete_account Edge Function and the web "Delete account" action must
-- be rolled back alongside this file -- with NO ACTION restored, deleting an
-- account that has redaction rows fails again.

-- ---------------------------------------------------------------------------
-- 1. Foreign keys back to NO ACTION (same pg_constraint resolution as the
--    migration, so the constraints are found regardless of their names).
-- ---------------------------------------------------------------------------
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
                'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s ON DELETE NO ACTION',
                v_pair.tbl, v_con.conname, v_pair.col, v_pair.reftbl);
            v_found := true;
        END LOOP;

        IF NOT v_found THEN
            RAISE EXCEPTION 'issue #93 rollback: no foreign key found on public.%(%) -> %',
                            v_pair.tbl, v_pair.col, v_pair.reftbl;
        END IF;
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. The original role check (verbatim from 20260927_profiles_access_role.sql)
-- ---------------------------------------------------------------------------
-- Will fail if any coordinator row is currently unlinked -- that is the
-- point: restoring NO ACTION means such a row must not exist.
ALTER TABLE public.profiles
    DROP CONSTRAINT IF EXISTS profiles_linked_clinician_id_role_check;

ALTER TABLE public.profiles
    ADD CONSTRAINT profiles_linked_clinician_id_role_check
    CHECK (
        (role = 'site_data_coordinator' AND linked_clinician_id IS NOT NULL)
        OR (role <> 'site_data_coordinator' AND linked_clinician_id IS NULL)
    );

-- ---------------------------------------------------------------------------
-- 3. The original guard body (verbatim from 20261003_profiles_identity_server_owned.sql)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.profiles_guard_identity_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    -- The roles PostgREST and the Edge Functions connect as. Anything else
    -- is a browser session.
    v_is_server BOOLEAN := current_user IN ('service_role', 'postgres', 'supabase_admin');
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
        OR NEW.linked_clinician_id IS DISTINCT FROM OLD.linked_clinician_id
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
    -- sends no role, so it does not trip either.
    IF TG_OP = 'UPDATE' AND OLD.whatsapp_verified IS TRUE THEN
        IF NEW.role IS DISTINCT FROM OLD.role THEN
            RAISE EXCEPTION 'role cannot be changed once registration is complete';
        END IF;
        IF NEW.linked_clinician_id IS DISTINCT FROM OLD.linked_clinician_id THEN
            RAISE EXCEPTION 'linked_clinician_id cannot be changed once registration is complete';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.profiles_guard_identity_columns() IS
    'Keeps role, linked_clinician_id, whatsapp_number and whatsapp_verified server-owned: forced to safe values on a client INSERT, rejected on a client UPDATE, and role/link still frozen once whatsapp_verified is true. Must stay SECURITY INVOKER so current_user is the caller.';

-- ---------------------------------------------------------------------------
-- 4. The audit table
-- ---------------------------------------------------------------------------
-- Dropping it discards the audit trail written so far. If those rows must
-- be kept, replace the DROP with nothing (an empty, unused table is all a
-- pre-issue-#93 schema had anyway -- the table did not exist before).
DROP TABLE IF EXISTS public.auth_audit_logs;
