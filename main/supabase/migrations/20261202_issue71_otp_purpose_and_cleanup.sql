-- Issue #71: an OTP row never recorded which flow its code was requested
-- for, and rows that expired or were used were never deleted.
--
-- Changes:
--   1. whatsapp_otps.purpose -- 'login' | 'signup' | 'reset' | 'verify',
--      written by send_whatsapp_otp and checked by verify_whatsapp_otp
--      against the verify `action`, so a code requested for one flow cannot
--      be replayed into another flow's action for the same phone number.
--      NULL means "written before this migration": those rows still verify,
--      so a code already in flight when this deploys does not die on it.
--   2. One-time sweep of rows older than a day. After this, send_whatsapp_otp
--      sweeps the same age cut on every send, so no scheduled job is needed.

alter table public.whatsapp_otps
  add column if not exists purpose text;

comment on column public.whatsapp_otps.purpose is
  'Which flow this code was requested for (login | signup | reset | verify). NULL for rows created before issue #71; verify_whatsapp_otp only enforces the binding when both the row purpose and the action''s expected purpose are known.';

delete from public.whatsapp_otps
where created_at < now() - interval '1 day';
