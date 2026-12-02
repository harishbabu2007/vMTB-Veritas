import { supabase } from '../Supabase/client';

/**
 * Formats phone number by removing any non-numeric characters
 * and ensuring it doesn't have a + prefix
 * Used for profiles.whatsapp_number storage
 */
export function formatPhoneNumber(phone: string): string {
  return phone.replace(/\D/g, '');
}

/**
 * Formats phone number to E.164 format (with + prefix)
 * Used for auth.users.phone storage
 */
export function formatPhoneE164(phone: string): string {
  const cleaned = phone.replace(/\D/g, '');
  return `+${cleaned}`;
}

/**
 * Parses Edge Function HTTP error responses into clean, user-friendly error strings.
 * Prevents technical errors (e.g. FunctionsHttpError, 400 status) from reaching the UI.
 */
export async function extractEdgeFunctionError(
  error: any,
  fallbackMessage: string = 'The OTP entered is incorrect. Please try again.'
): Promise<string> {
  if (!error) return fallbackMessage;

  try {
    // If error object has a response context, attempt to parse its JSON payload
    if (error.context && typeof error.context.json === 'function') {
      const body = await error.context.json();
      if (body?.error && typeof body.error === 'string') {
        return body.error;
      }
    }
  } catch (e) {
    console.error('Failed to parse Edge Function error context JSON:', e);
  }

  // If error.message is user-facing (not technical), surface it
  if (error.message && typeof error.message === 'string') {
    const msg = error.message;
    if (
      !msg.includes('non-2xx') &&
      !msg.includes('FunctionsHttpError') &&
      !msg.includes('Failed to fetch') &&
      !msg.includes('Failed to load') &&
      !msg.includes('HTTP 400') &&
      !msg.includes('Edge Function')
    ) {
      return msg;
    }
  }

  return fallbackMessage;
}

/**
 * What an OTP code is being requested for. Stored on the `whatsapp_otps`
 * row at send time and checked against the verify `action`, so a code
 * requested for one flow cannot be replayed into another (issue #71).
 *
 * - `login`  -- also makes the server refuse numbers with no account
 * - `signup` -- completing signup / Google OAuth account creation
 * - `reset`  -- forgot-password reset_verify
 * - `verify` -- verifying or changing a WhatsApp number on an existing account
 */
export type OtpPurpose = 'login' | 'signup' | 'reset' | 'verify';

/**
 * Sends WhatsApp OTP to the provided phone number.
 *
 * `purpose: 'login'` asks the server to send only to a registered number. A
 * number with no account comes back as `code: 'not_registered'` (no code is
 * sent), which is how the login form knows to offer signup -- without the
 * browser ever looking up whose number it is.
 */
export async function sendWhatsAppOTP(
  phone: string,
  purpose?: OtpPurpose
): Promise<{ success: boolean; error?: string; code?: string }> {
  try {
    const formattedPhone = formatPhoneNumber(phone);

    const { data, error } = await supabase.functions.invoke('send_whatsapp_otp', {
      body: purpose ? { phone: formattedPhone, purpose } : { phone: formattedPhone },
    });

    if (error) {
      console.error('Error sending WhatsApp OTP:', error);
      // The body can be read once; take the machine-readable code from a
      // clone so extractEdgeFunctionError still gets the message.
      let code: string | undefined;
      try {
        if (error.context && typeof error.context.clone === 'function') {
          const parsed = await error.context.clone().json();
          if (typeof parsed?.code === 'string') code = parsed.code;
        }
      } catch {
        // Not a JSON body; the message below is still shown.
      }
      const cleanErr = await extractEdgeFunctionError(error, 'Failed to send OTP. Please try again.');
      return { success: false, error: cleanErr, code };
    }

    if (data?.error) {
      return { success: false, error: data.error };
    }

    return { success: true };
  } catch (error) {
    console.error('Error sending WhatsApp OTP:', error);
    const cleanErr = await extractEdgeFunctionError(error, 'Failed to send OTP. Please try again.');
    return { success: false, error: cleanErr };
  }
}

/**
 * Verifies WhatsApp OTP and creates user account (legacy email+password flow)
 */
export async function verifyWhatsAppOTPAndCreateUser(params: {
  phone: string;
  phoneE164: string;
  otp: string;
  email: string;
  password: string;
  full_name: string;
  profession?: string;
  hospital?: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const formattedPhone = formatPhoneNumber(params.phone);

    const payload = {
      phone: formattedPhone,
      phone_e164: params.phoneE164,
      otp: params.otp,
      action: 'signup',
      email: params.email,
      password: params.password,
      full_name: params.full_name,
      profession: params.profession,
      hospital: params.hospital,
    };

    const { data, error } = await supabase.functions.invoke('verify_whatsapp_otp', {
      body: payload,
    });

    if (error) {
      console.error('Error verifying WhatsApp OTP:', error);
      const cleanErr = await extractEdgeFunctionError(error, 'The OTP entered is incorrect. Please try again.');
      return { success: false, error: cleanErr };
    }

    if (data?.error) {
      return { success: false, error: data.error };
    }

    return { success: true };
  } catch (error) {
    console.error('Error verifying WhatsApp OTP:', error);
    const cleanErr = await extractEdgeFunctionError(error, 'The OTP entered is incorrect. Please try again.');
    return { success: false, error: cleanErr };
  }
}

/**
 * Verifies WhatsApp OTP for an existing user (e.g. Google OAuth signup completion).
 * Updates user password, confirmed phone in auth.users, and completes profile.
 */
export async function verifyWhatsAppOTPForExistingUser(params: {
  phone: string;
  otp: string;
  userId: string;
  password?: string;
  phoneE164?: string;
  fullName?: string;
  profession?: string;
  hospital?: string;
  role?: string;
  linkedClinicianId?: string | null;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const formattedPhone = formatPhoneNumber(params.phone);

    const payload = {
      phone: formattedPhone,
      otp: params.otp,
      action: 'signup',
      user_id: params.userId,
      password: params.password,
      phone_e164: params.phoneE164,
      full_name: params.fullName,
      profession: params.profession,
      hospital: params.hospital,
      role: params.role,
      linked_clinician_id: params.linkedClinicianId,
    };

    const { data, error } = await supabase.functions.invoke('verify_whatsapp_otp', {
      body: payload,
    });

    if (error) {
      console.error('Error verifying WhatsApp OTP for existing user:', error);
      const cleanErr = await extractEdgeFunctionError(error, 'The OTP entered is incorrect. Please try again.');
      return { success: false, error: cleanErr };
    }

    if (data?.error) {
      return { success: false, error: data.error };
    }

    return { success: true };
  } catch (error) {
    console.error('Error verifying WhatsApp OTP for existing user:', error);
    const cleanErr = await extractEdgeFunctionError(error, 'The OTP entered is incorrect. Please try again.');
    return { success: false, error: cleanErr };
  }
}

/**
 * Verifies WhatsApp OTP for Login flow.
 * Returns an email and email_otp token to authenticate directly on client.
 */
export async function verifyWhatsAppOTPForLogin(params: {
  phone: string;
  otp: string;
}): Promise<{ success: boolean; email?: string; email_otp?: string; error?: string }> {
  try {
    const formattedPhone = formatPhoneNumber(params.phone);

    const payload = {
      phone: formattedPhone,
      otp: params.otp,
      action: 'login',
    };

    const { data, error } = await supabase.functions.invoke('verify_whatsapp_otp', {
      body: payload,
    });

    if (error) {
      console.error('Error verifying WhatsApp OTP for login:', error);
      const cleanErr = await extractEdgeFunctionError(error, 'The OTP entered is incorrect. Please try again.');
      return { success: false, error: cleanErr };
    }

    if (data?.error) {
      return { success: false, error: data.error };
    }

    return {
      success: true,
      email: data.email,
      email_otp: data.email_otp,
    };
  } catch (error) {
    console.error('Error verifying WhatsApp OTP for login:', error);
    const cleanErr = await extractEdgeFunctionError(error, 'The OTP entered is incorrect. Please try again.');
    return { success: false, error: cleanErr };
  }
}

/**
 * Verifies WhatsApp OTP for Forgot Password flow.
 * Returns user_id if matching account is found.
 */
export async function verifyWhatsAppOTPForReset(params: {
  phone: string;
  otp: string;
}): Promise<{ success: boolean; userId?: string; resetToken?: string; error?: string }> {
  try {
    const formattedPhone = formatPhoneNumber(params.phone);

    const payload = {
      phone: formattedPhone,
      otp: params.otp,
      action: 'reset_verify',
    };

    const { data, error } = await supabase.functions.invoke('verify_whatsapp_otp', {
      body: payload,
    });

    if (error) {
      console.error('Error verifying WhatsApp OTP for password reset:', error);
      const cleanErr = await extractEdgeFunctionError(error, 'The OTP entered is incorrect. Please try again.');
      return { success: false, error: cleanErr };
    }

    if (data?.error) {
      return { success: false, error: data.error };
    }

    return {
      success: true,
      userId: data.user_id,
      resetToken: data.reset_token,
    };
  } catch (error) {
    console.error('Error verifying WhatsApp OTP for password reset:', error);
    const cleanErr = await extractEdgeFunctionError(error, 'The OTP entered is incorrect. Please try again.');
    return { success: false, error: cleanErr };
  }
}

/**
 * Completes password reset for verified user. `resetToken` is the short-lived
 * ticket returned by verifyWhatsAppOTPForReset — the Edge Function requires
 * it as proof that an OTP was actually verified for this account; without it,
 * this call would just be an unauthenticated password reset by user_id.
 */
export async function completePasswordReset(params: {
  userId: string;
  newPassword: string;
  resetToken: string;
  phone?: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const payload = {
      user_id: params.userId,
      password: params.newPassword,
      reset_token: params.resetToken,
      phone: params.phone ? formatPhoneNumber(params.phone) : undefined,
      action: 'reset_password',
    };

    const { data, error } = await supabase.functions.invoke('verify_whatsapp_otp', {
      body: payload,
    });

    if (error) {
      console.error('Error completing password reset:', error);
      const cleanErr = await extractEdgeFunctionError(error, 'Failed to reset password. Please try again.');
      return { success: false, error: cleanErr };
    }

    if (data?.error) {
      return { success: false, error: data.error };
    }

    return { success: true };
  } catch (error) {
    console.error('Error completing password reset:', error);
    const cleanErr = await extractEdgeFunctionError(error, 'Failed to reset password. Please try again.');
    return { success: false, error: cleanErr };
  }
}

/**
 * Checks whether a normalized phone number is already registered in the profiles table.
 */
export async function isPhoneNumberRegistered(
  phone: string,
  currentUserId?: string
): Promise<{ registered: boolean; error?: string }> {
  try {
    const cleanPhone = formatPhoneNumber(phone);
    if (!cleanPhone) return { registered: false };

    // Answered server-side: this is a question about accounts that are not
    // the caller's, so the browser has no business reading `profiles` to
    // answer it (20261003_profile_phone_lookup_rpcs.sql).
    const { data, error } = await supabase.rpc('phone_number_registered', {
      p_phone: cleanPhone,
      p_exclude_user_id: currentUserId ?? null,
    });

    if (error) {
      console.error('Error checking duplicate phone number:', error);
      return { registered: false, error: error.message };
    }

    return { registered: data === true };
  } catch (err) {
    console.error('Error checking duplicate phone number:', err);
    return { registered: false };
  }
}

/**
 * Resolves a phone number to an existing, fully-registered clinician's
 * profile id -- used at Site Data Coordinator signup to link the new
 * account to the clinician it acts on behalf of. Deliberately returns the
 * resolved id (not the phone string itself) so a later phone-number change
 * on the clinician's account can't retroactively affect an already-
 * established link (see profiles.linked_clinician_id).
 */
export type ClinicianLookupResult =
  | { ok: true; id: string; fullName: string | null }
  | { ok: false; reason: 'not_found' | 'ambiguous' | 'not_clinician' | 'unverified' | 'error' };

export async function findClinicianByPhone(phone: string): Promise<ClinicianLookupResult> {
  try {
    const cleanPhone = formatPhoneNumber(phone);
    if (!cleanPhone) return { ok: false, reason: 'not_found' };

    // Resolved server-side. The browser used to read `profiles` filtered by
    // the clinician's number, which needs cross-user read access to a table
    // holding every user's name, hospital and phone number. The RPC answers
    // the one question and returns only the id and display name, and only for
    // a unique verified clinician — including the same ambiguity case the old
    // two-row fetch was careful about, where one number is stored in two
    // formats (20261003_profile_phone_lookup_rpcs.sql).
    const { data, error } = await supabase.rpc('find_clinician_by_phone', {
      p_phone: cleanPhone,
    });

    if (error) {
      console.error('Error resolving clinician by phone:', error);
      return { ok: false, reason: 'error' };
    }

    const result = data as
      | { ok: true; id: string; full_name: string | null }
      | { ok: false; reason: string }
      | null;

    if (!result) return { ok: false, reason: 'error' };
    if (result.ok) return { ok: true, id: result.id, fullName: result.full_name ?? null };

    const reason = result.reason;
    return {
      ok: false,
      reason:
        reason === 'not_found' || reason === 'ambiguous' ||
        reason === 'not_clinician' || reason === 'unverified'
          ? reason
          : 'error',
    };
  } catch (err) {
    console.error('Error resolving clinician by phone:', err);
    return { ok: false, reason: 'error' };
  }
}
