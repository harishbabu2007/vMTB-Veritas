import { createContext, useContext, useEffect, useMemo, useReducer, useRef, ReactNode } from 'react';
import { supabase } from '../Supabase/client';
import { THEME_CACHE_PREFIX } from '../utils/themeStorage';
import {
  authReducer,
  currentSession,
  type AuthState,
  type AuthUser,
  type UserRole,
} from '../auth/authState';

export type { AuthUser, UserRole };

interface AuthContextType {
  // The single typed auth value everything below is derived from
  // (main/src/auth/authState.ts). Route guards read it and pass it to
  // decideRoute(); pages should keep using the derived fields.
  authState: AuthState;
  // All of the fields below are DERIVED from the one AuthState value
  // (main/src/auth/authState.ts); their names and semantics are unchanged
  // so pages using them didn't have to change (issue #70, suggested fix 4).
  // `isAuthenticated` is true only for a session Supabase has confirmed --
  // the localStorage-cached user is display-only while booting.
  isAuthenticated: boolean;
  user: AuthUser | null;
  loading: boolean;
  isInPasswordRecovery: boolean;
  // null = still checking (treat like `loading`); false = signed in but
  // registration (WhatsApp verification) never finished.
  registrationComplete: boolean | null;
  // null = still checking (same "unknown" treatment as registrationComplete).
  role: UserRole | null;
  linkedClinicianId: string | null;
  // For a clinician/mtb_expert, their own id. For a site_data_coordinator,
  // the linked clinician's id -- so every case/MTB write and ownership
  // check the SDC performs lands on and reads as the clinician's own data.
  effectiveOwnerId: string | null;
  markRegistrationComplete: () => void;
  // Like markRegistrationComplete: AuthContext's own role/linked_clinician_id
  // state is refreshed off auth *events*, not table writes, so it doesn't
  // know a just-finished signup's chosen role until the next profile load.
  // Signup.tsx calls this right after writing the real values to `profiles`
  // so the very next route guard (RoleRoute) sees them immediately.
  setKnownRole: (role: UserRole, linkedClinicianId?: string | null) => void;
  // The `profile_error` state's retry: re-runs the profile check instead
  // of sending the user to /signup (issue #70, suggested fix 2).
  retryProfileLoad: () => void;
  updateAvatarKey: (avatarKey: string | null) => void;
  updateProfileInfo: (name: string, profession: string | null) => void;
  login: (email: string, password: string) => Promise<void>;
  loginWithPhone: (countryCode: string, phoneNumber: string, password: string) => Promise<void>;
  sendPhoneOtp: (countryCode: string, phoneNumber: string) => Promise<void>;
  verifyPhoneOtp: (countryCode: string, phoneNumber: string, otpCode: string) => Promise<void>;
  signInWithGoogle: (flow?: 'login' | 'signup') => Promise<void>;
  signup: (params: {
    name: string;
    email: string;
    password: string;
    profession?: string;
    hospital?: string;
    whatsappNumber?: string;
  }) => Promise<void>;
  requestPasswordReset: (email: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// Storage key for user info only
const AUTH_USER_STORAGE_KEY = 'vmtb.auth.user';

const canUseStorage = () => typeof window !== 'undefined' && !!window.localStorage;

const storeUser = (user: AuthUser | null) => {
  if (!canUseStorage()) return;
  try {
    if (!user) {
      window.localStorage.removeItem(AUTH_USER_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(AUTH_USER_STORAGE_KEY, JSON.stringify(user));
  } catch {
    // localStorage can throw even when present (Safari private browsing /
    // "Block All Cookies") — the cached user is a convenience, not a
    // requirement, so just skip persisting it.
  }
};

const readStoredUser = (): AuthUser | null => {
  if (!canUseStorage()) return null;
  try {
    const raw = window.localStorage.getItem(AUTH_USER_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as AuthUser;
  } catch (_err) {
    return null;
  }
};

// Initial reducer state: booting, with the cached user kept for display
// only. It can no longer satisfy `isAuthenticated` by itself (issue #70,
// problem 4) — Supabase has to confirm the session first. Skipped on
// /reset-password with a recovery hash, as before, to avoid racing the
// recovery flow.
function initAuthState(): AuthState {
  const onResetPasswordWithHash =
    typeof window !== 'undefined' &&
    window.location.pathname === '/reset-password' &&
    window.location.hash.includes('access_token');
  return { phase: 'booting', cachedUser: onResetPasswordWithHash ? null : readStoredUser() };
}

const toAuthUser = (u: { id: string; email?: string | null; user_metadata?: Record<string, unknown> }): AuthUser => ({
  id: u.id,
  email: u.email ?? null,
  name: u.user_metadata?.name as string | undefined,
});

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(authReducer, undefined, initAuthState);

  // Latest state for the event handlers registered once on mount (they
  // must not re-subscribe on every render).
  const stateRef = useRef(state);
  stateRef.current = state;

  // One profile fetch per user id: auth events (TOKEN_REFRESHED, a
  // repeated SIGNED_IN) re-deliver the same user and must not refetch --
  // or reset a check that already resolved -- for it.
  const profileLoadUserIdRef = useRef<string | null>(null);

  // ---- Derived from the single state value (old context fields) ----
  const session = currentSession(state);
  const loading = state.phase === 'booting';
  const isInPasswordRecovery = state.phase === 'password_recovery';
  // Cached user shows while booting (name display), but never counts as
  // signed in.
  const user = state.phase === 'booting' ? state.cachedUser : (session?.user ?? null);
  const isAuthenticated = session !== null;
  const registrationComplete =
    session?.phase === 'ready' ? true : session?.phase === 'registration_incomplete' ? false : null;
  const role =
    session?.phase === 'ready' || session?.phase === 'registration_incomplete' ? session.role : null;
  const linkedClinicianId =
    session?.phase === 'ready' || session?.phase === 'registration_incomplete'
      ? session.linkedClinicianId
      : null;
  const effectiveOwnerId = role === 'site_data_coordinator' ? linkedClinicianId : (user?.id ?? null);

  // Keep the cached user in sync with what's on screen (and cleared on
  // sign-out), replacing the scattered storeUser() calls. While booting we
  // don't touch storage at all: a tab opening /reset-password starts with
  // no cached user and must not wipe the key out from under other tabs
  // before Supabase has even answered here.
  useEffect(() => {
    if (loading) return;
    storeUser(user);
  }, [user, loading]);

  // Reset the per-user profile fetch guard whenever we leave the signed-in
  // phases, so the next sign-in (or TOKEN_REFRESHED) always runs a fresh
  // profile load. No path can leave a stale id here and wedge the UI on
  // "Loading...".
  useEffect(() => {
    if (!isAuthenticated) profileLoadUserIdRef.current = null;
  }, [isAuthenticated]);

  // Same round trip the old name-only fetch already made; now also decides
  // whether registration (WhatsApp verification) is complete for this
  // session, from the one server-set `whatsapp_verified` column -- not
  // from whether a `profiles` row merely exists (backfillProfileFromMetadata
  // below can create a bare row, e.g. from a Google account's display name,
  // for a signup that was never actually finished).
  //
  // The outcome is classified, not blanket-applied (issue #70, problems
  // 1-3):
  //   - a *failed read* (network, timeout, RLS) → profile_error, retryable.
  //     It never means "registration incomplete" and never triggers a
  //     write: a flaky connection must not bounce a finished clinician to
  //     /signup, and a failed read must not cause a write.
  //   - a genuinely *missing row* (PostgREST PGRST116) → backfill from auth
  //     metadata, then registration_incomplete('no_profile_row').
  //   - row exists but unverified → registration_incomplete('not_verified').
  //   - verified but roleless → profile_error('missing_role'): show the
  //     data problem instead of silently defaulting to 'clinician'.
  const loadProfile = async (id: string) => {
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('full_name, profession, avatar_key, whatsapp_verified, role, linked_clinician_id')
        .eq('id', id)
        .single();
      const profile = data as {
        full_name?: string;
        profession?: string | null;
        avatar_key?: string | null;
        whatsapp_verified?: boolean | null;
        role?: UserRole | null;
        linked_clinician_id?: string | null;
      } | null;

      if (error) {
        if (error.code === 'PGRST116') {
          // No profile row at all: the signup never finished. Backfill what
          // we can from auth metadata (a write on a *successful* read of a
          // genuinely absent row -- not on an error).
          await backfillProfileFromMetadata(id);
          dispatch({
            type: 'PROFILE_LOADED',
            userId: id,
            profile: { status: 'incomplete', reason: 'no_profile_row', role: null, linkedClinicianId: null },
          });
          return;
        }
        // Anything else -- network failure, timeout, RLS hiccup -- is a
        // retryable load failure, nothing more. Crucially: no backfill, no
        // 'incomplete'.
        dispatch({ type: 'PROFILE_FAILED', userId: id, reason: 'load_failed' });
        return;
      }

      if (!profile) {
        // Defensive: .single() reports zero rows as PGRST116, but treat a
        // silent null the same way.
        await backfillProfileFromMetadata(id);
        dispatch({
          type: 'PROFILE_LOADED',
          userId: id,
          profile: { status: 'incomplete', reason: 'no_profile_row', role: null, linkedClinicianId: null },
        });
        return;
      }

      const name = profile.full_name;
      const profession = profile.profession ?? null;
      if (name) {
        dispatch({
          type: 'USER_PATCHED',
          patch: { name, profession, avatarKey: profile.avatar_key ?? null },
        });
      } else {
        // Row exists but has no display name yet: fill it from auth
        // metadata. The read succeeded, so writing here is fine.
        await backfillProfileFromMetadata(id);
      }

      if (!profile.whatsapp_verified) {
        dispatch({
          type: 'PROFILE_LOADED',
          userId: id,
          profile: {
            status: 'incomplete',
            reason: 'not_verified',
            role: profile.role ?? null,
            linkedClinicianId: profile.linked_clinician_id ?? null,
          },
        });
        return;
      }

      if (!profile.role) {
        dispatch({ type: 'PROFILE_FAILED', userId: id, reason: 'missing_role' });
        return;
      }

      dispatch({
        type: 'PROFILE_LOADED',
        userId: id,
        profile: {
          status: 'ready',
          role: profile.role,
          linkedClinicianId: profile.linked_clinician_id ?? null,
        },
      });
    } catch (_err) {
      // Unexpected throw (not a handled PostgrestError): same retryable
      // failure. Never 'incomplete', never a write.
      dispatch({ type: 'PROFILE_FAILED', userId: id, reason: 'load_failed' });
    }
  };

  const backfillProfileFromMetadata = async (id: string) => {
    try {
      const { data: authData } = await supabase.auth.getUser();
      const meta = (authData.user as any)?.user_metadata || {};
      const fullName = meta.name as string | undefined;
      const profession = meta.profession as string | undefined;
      const hospital = meta.hospital as string | undefined;
      // whatsapp_number is deliberately not carried across from signup
      // metadata: it is server-owned, written by verify_whatsapp_otp only
      // once an OTP has actually been checked
      // (20261003_profiles_identity_server_owned.sql). Sending it here would
      // now be rejected by the column grants.
      if (!fullName && !profession && !hospital) return;

      await supabase.from('profiles').upsert({
        id,
        full_name: fullName,
        profession,
        hospital,
      }, { onConflict: 'id' });

      if (fullName || profession) {
        dispatch({
          type: 'USER_PATCHED',
          // undefined fields are ignored by the patch: only overwrite what
          // the metadata actually carries.
          patch: { name: fullName, profession },
        });
      }
    } catch (_err) {
      // Ignore failures; do not block auth flow
    }
  };

  const beginProfileLoad = (id: string) => {
    if (profileLoadUserIdRef.current === id) return;
    profileLoadUserIdRef.current = id;
    return loadProfile(id);
  };

  const retryProfileLoad = () => {
    const id = currentSession(stateRef.current)?.user.id;
    if (!id) return;
    dispatch({ type: 'RETRY_PROFILE' });
    loadProfile(id);
  };

  const markRegistrationComplete = () => dispatch({ type: 'REGISTRATION_COMPLETED' });

  const setKnownRole = (newRole: UserRole, newLinkedClinicianId: string | null = null) => {
    dispatch({ type: 'SET_KNOWN_ROLE', role: newRole, linkedClinicianId: newLinkedClinicianId });
  };

  const updateAvatarKey = (avatarKey: string | null) => {
    dispatch({ type: 'USER_PATCHED', patch: { avatarKey } });
  };

  // Keeps the cached name/profession in sync after a profile edit so the
  // meeting join link (which carries name/role) never uses stale values.
  const updateProfileInfo = (name: string, profession: string | null) => {
    dispatch({ type: 'USER_PATCHED', patch: { name, profession } });
  };

  useEffect(() => {
    // Subscribe to auth state changes - this handles initial session load AND subsequent changes
    const { data: authSub } = supabase.auth.onAuthStateChange((event, session) => {
      // Track PASSWORD_RECOVERY event specifically
      if (event === 'PASSWORD_RECOVERY') {
        dispatch({ type: 'RECOVERY_STARTED', user: session?.user ? toAuthUser(session.user) : null });
      }

      const u = session?.user;
      if (u) {
        dispatch({ type: 'SESSION_LOADED', user: toAuthUser(u) });
        // Fire-and-forget profile fetch (name + registration status)
        beginProfileLoad(u.id);
      } else if (event !== 'PASSWORD_RECOVERY') {
        // No session: SIGNED_OUT, or INITIAL_SESSION reporting none (e.g.
        // the stored token couldn't be refreshed). SIGNED_OUT always moves
        // to `signed_out` -- that's correct for a real sign-out, and a
        // failed refresh should land on /login too.
        dispatch({ type: 'SIGNED_OUT' });
      }
    });

    // Listen for user info changes from other tabs. This only ever patches
    // the details of a session we already confirmed -- it never signs this
    // tab out (real sign-outs reach every tab through Supabase's own
    // SIGNED_OUT event over BroadcastChannel), and it never grants access
    // on its own (issue #70, problem 4). A stored user for a *different*
    // id is ignored: the auth event for that switch will handle it.
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key !== AUTH_USER_STORAGE_KEY) return;
      const sessionUser = currentSession(stateRef.current)?.user;
      if (!sessionUser) return;
      const newUser = readStoredUser();
      if (!newUser || newUser.id !== sessionUser.id) return;
      dispatch({ type: 'USER_PATCHED', patch: newUser });
    };

    window.addEventListener('storage', handleStorageChange);

    return () => {
      authSub.subscription.unsubscribe();
      window.removeEventListener('storage', handleStorageChange);
    };
  }, []);

  const login = async (email: string, password: string) => {
    const { error, data } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    const u = data.user;
    if (u) {
      dispatch({ type: 'SESSION_LOADED', user: toAuthUser(u) });
      // Fire-and-forget profile name fetch to avoid blocking UI
      beginProfileLoad(u.id);
    }
  };

  const loginWithPhone = async (countryCode: string, phoneNumber: string, password: string) => {
    const cleanCountryCode = countryCode.replace(/\D/g, '');
    const cleanPhoneNumber = phoneNumber.replace(/\D/g, '');
    const fullPhone = `${cleanCountryCode}${cleanPhoneNumber}`;


    // Step 1: resolve the phone number to its sign-in email, server-side.
    //
    // The browser used to look the profile up itself and then ask the Edge
    // Function for that id's email. Both halves are gone: reading `profiles`
    // by someone else's phone number needs cross-user read access that the
    // browser should not have, and the id-keyed lookup was an
    // id-to-email oracle. `get_email` now takes the phone number and
    // resolves it server-side, returning nothing for an unknown or ambiguous
    // one (20261003_profiles_identity_server_owned.sql and the
    // verify_whatsapp_otp notes).
    const { data: edgeData, error: edgeErr } = await supabase.functions.invoke('verify_whatsapp_otp', {
      body: { action: 'get_email', phone: fullPhone }
    });

    if (edgeErr) {
      console.error('[AUTH] Sign-in email lookup failed');
      throw new Error('Could not sign in right now. Please try again.');
    }
    // An unknown or ambiguous number resolves to no email. Login turns this
    // message into its "create your account" redirect.
    if (!edgeData?.email) {
      throw new Error('No account was found with this phone number.');
    }

    const userEmail = edgeData.email;

    // Step 3: Authenticate with Supabase Auth using email & entered password
    const { error, data } = await supabase.auth.signInWithPassword({
      email: userEmail,
      password: password,
    });

    if (error) {
      if (error.message.includes('Invalid login credentials')) {
        throw new Error('Invalid credentials');
      }
      throw error;
    }

    const u = data.user;
    if (u) {
      dispatch({ type: 'SESSION_LOADED', user: toAuthUser(u) });
      beginProfileLoad(u.id);
    }
  };

  const sendPhoneOtp = async (countryCode: string, phoneNumber: string) => {
    // Construct E.164 format phone number (with +)
    const cleanCountryCode = countryCode.replace(/\D/g, '');
    const cleanPhoneNumber = phoneNumber.replace(/\D/g, '');
    const phoneE164 = `+${cleanCountryCode}${cleanPhoneNumber}`;


    const { error } = await supabase.auth.signInWithOtp({
      phone: phoneE164
    });
    if (error) throw error;
  };

  const verifyPhoneOtp = async (countryCode: string, phoneNumber: string, otpCode: string) => {
    // Construct E.164 format phone number (with +)
    const cleanCountryCode = countryCode.replace(/\D/g, '');
    const cleanPhoneNumber = phoneNumber.replace(/\D/g, '');
    const phoneE164 = `+${cleanCountryCode}${cleanPhoneNumber}`;


    const { error, data } = await supabase.auth.verifyOtp({
      phone: phoneE164,
      token: otpCode,
      type: 'sms'
    });
    if (error) throw error;
    const u = data.user;
    if (u) {
      dispatch({ type: 'SESSION_LOADED', user: toAuthUser(u) });
      // Fire-and-forget profile name fetch to avoid blocking UI
      beginProfileLoad(u.id);
    }
  };

  const signInWithGoogle = async (flow: 'login' | 'signup' = 'login') => {
    const redirectUrl = `${window.location.origin}/auth/callback${flow === 'signup' ? '?flow=signup' : ''}`;
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: redirectUrl,
      },
    });
    if (error) throw error;
  };

  const signup = async ({ name, email, password, profession, hospital, whatsappNumber }: {
    name: string; email: string; password: string; profession?: string; hospital?: string; whatsappNumber?: string;
  }) => {
    const { error, data } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: { name, profession, hospital, whatsappNumber },
      },
    });
    if (error) throw error;
    const u = data.user;
    if (u) {
      dispatch({ type: 'SESSION_LOADED', user: { id: u.id, email: u.email ?? null, name, profession: profession ?? null } });
      // Create profile record. whatsapp_number stays out of this: it is
      // server-owned and only verify_whatsapp_otp writes it, after an OTP
      // check (20261003_profiles_identity_server_owned.sql). It still rides
      // in user_metadata above, which is where the OTP step reads it from.
      await supabase.from('profiles').upsert({
        id: u.id,
        full_name: name,
        profession,
        hospital,
      }, { onConflict: 'id' });
    }
  };

  const requestPasswordReset = async (email: string) => {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin + '/reset-password',
    });
    if (error) throw error;
  };

  const logout = async () => {
    try {
      await supabase.auth.signOut();
    } catch (err) {
      console.error('[AUTH] Error during supabase.auth.signOut():', err);
    } finally {
      dispatch({ type: 'SIGNED_OUT' });
      if (canUseStorage()) {
        try {
          window.localStorage.removeItem(AUTH_USER_STORAGE_KEY);
          for (let i = window.localStorage.length - 1; i >= 0; i--) {
            const key = window.localStorage.key(i);
            // Per-user theme hints stay: they're keyed by user id, so they can't
            // reach another person, and keeping them stops the returning user's
            // theme flashing light while their profile loads.
            if (key && !key.startsWith(THEME_CACHE_PREFIX) && (key.startsWith('sb-') || key.includes('supabase') || key.includes('vmtb'))) {
              window.localStorage.removeItem(key);
            }
          }
        } catch {
          // Storage access can throw mid-loop (Safari private browsing /
          // "Block All Cookies") — logout has already cleared in-memory
          // state above, so a partial clear here isn't a functional problem.
        }
      }
    }
  };

  const value = useMemo(() => ({ authState: state, isAuthenticated, user, loading, isInPasswordRecovery, registrationComplete, role, linkedClinicianId, effectiveOwnerId, markRegistrationComplete, setKnownRole, retryProfileLoad, updateAvatarKey, updateProfileInfo, login, loginWithPhone, sendPhoneOtp, verifyPhoneOtp, signInWithGoogle, signup, requestPasswordReset, logout }), [state, isAuthenticated, user, loading, isInPasswordRecovery, registrationComplete, role, linkedClinicianId, effectiveOwnerId]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
