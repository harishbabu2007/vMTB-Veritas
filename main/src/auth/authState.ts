// One typed value for the sign-in gate (issue #70).
//
// Whether a visitor can see a page depends on a chain of checks (signed in?
// profile loaded? registration finished? role known and allowed? password
// recovery?). That chain is a state machine; this file is its single source
// of truth. The old shape -- five state variables, a ref and a 2-second
// timer, with the routing rules written twice -- let impossible
// combinations exist (e.g. "signed in" from a cached user that Supabase
// never confirmed) and let a failed profile load masquerade as an
// unfinished signup. A discriminated union makes those unrepresentable.

export type AuthUser = {
  id: string;
  email: string | null;
  name?: string;
  profession?: string | null;
  avatarKey?: string | null;
};

export type UserRole = 'clinician' | 'site_data_coordinator' | 'mtb_expert';

// Where each role lands at its own "home" -- used by RoleRoute when a role
// hits a route it isn't allowed on, and by AuthRedirect at the root `/`.
export function roleHomePath(role: UserRole | null): string {
  switch (role) {
    case 'site_data_coordinator':
      return '/sdc/my-cases';
    case 'mtb_expert':
      return '/mtb-exp/mtbs';
    default:
      return '/my-cases';
  }
}

// Why a signed-in session couldn't produce a usable account.
//  - 'load_failed':  the `profiles` read failed (network, timeout, RLS).
//                    Retryable -- and specifically NOT the same as an
//                    unfinished signup (the old code conflated them and
//                    bounced flaky connections to /signup).
//  - 'missing_role': the row exists and is verified but has no `role`.
//                    The UI routes by role, so show the problem instead of
//                    silently guessing 'clinician'.
export type ProfileErrorReason = 'load_failed' | 'missing_role';

// Why registration (WhatsApp verification) isn't finished. Server-owned
// boolean, but the UI must be able to tell "no profile row yet" apart from
// "row exists, not verified yet".
export type RegistrationReason = 'no_profile_row' | 'not_verified';

// The signed-in half of the machine: a session Supabase has confirmed,
// walked through its profile check.
export type SignedInState =
  | { phase: 'checking_profile'; user: AuthUser }
  | { phase: 'profile_error'; user: AuthUser; reason: ProfileErrorReason }
  | {
      phase: 'registration_incomplete';
      user: AuthUser;
      role: UserRole | null;
      linkedClinicianId: string | null;
      reason: RegistrationReason;
    }
  | { phase: 'ready'; user: AuthUser; role: UserRole; linkedClinicianId: string | null };

export type AuthState =
  // Waiting for Supabase's initial session. `cachedUser` is a display-only
  // name from localStorage: it can never satisfy `isAuthenticated` by
  // itself (issue #70, problem 4).
  | { phase: 'booting'; cachedUser: AuthUser | null }
  | { phase: 'signed_out' }
  // Arrived via a reset link. A recovery link IS a real session, so the
  // signed-in sub-state rides along: profile loading keeps working while
  // the user sits on /reset-password, and the recovery phase itself lasts
  // until SIGNED_OUT (matching the old isInPasswordRecovery flag).
  | { phase: 'password_recovery'; session: SignedInState | null }
  | SignedInState;

export type ProfileLoaded =
  | { status: 'ready'; role: UserRole; linkedClinicianId: string | null }
  | {
      status: 'incomplete';
      reason: RegistrationReason;
      role: UserRole | null;
      linkedClinicianId: string | null;
    };

export type AuthEvent =
  | { type: 'SESSION_LOADED'; user: AuthUser }
  | { type: 'SIGNED_OUT' }
  | { type: 'RECOVERY_STARTED'; user: AuthUser | null }
  | { type: 'PROFILE_LOADED'; userId: string; profile: ProfileLoaded }
  | { type: 'PROFILE_FAILED'; userId: string; reason: ProfileErrorReason }
  | { type: 'REGISTRATION_COMPLETED' }
  | { type: 'SET_KNOWN_ROLE'; role: UserRole; linkedClinicianId: string | null }
  | { type: 'RETRY_PROFILE' }
  | { type: 'BOOT_TIMEOUT' }
  | { type: 'USER_PATCHED'; patch: Partial<AuthUser> };

export function isSignedIn(state: AuthState): state is SignedInState {
  return (
    state.phase === 'checking_profile' ||
    state.phase === 'profile_error' ||
    state.phase === 'registration_incomplete' ||
    state.phase === 'ready'
  );
}

// The confirmed session, wherever it currently lives in the state.
export function currentSession(state: AuthState): SignedInState | null {
  if (isSignedIn(state)) return state;
  if (state.phase === 'password_recovery') return state.session;
  return null;
}

// Applies `fn` to the signed-in sub-state, whether it sits at the top level
// or inside a recovery phase; leaves everything else untouched.
function mapSession(state: AuthState, fn: (s: SignedInState) => SignedInState): AuthState {
  if (isSignedIn(state)) return fn(state);
  if (state.phase === 'password_recovery' && state.session) {
    return { ...state, session: fn(state.session) };
  }
  return state;
}

// Auth events (TOKEN_REFRESHED, a repeated SIGNED_IN, another tab's write)
// re-deliver the same user, usually without the profile name. Merge so
// everything keyed on `user` doesn't treat it as a new login, keep the
// already-loaded name / profession / avatar, and return the previous
// object when nothing actually changed so React can bail out.
function mergeUser(prev: AuthUser, next: AuthUser): AuthUser {
  const merged: AuthUser = {
    ...next,
    name: next.name ?? prev.name,
    profession: next.profession ?? prev.profession,
    avatarKey: next.avatarKey ?? prev.avatarKey,
  };
  return prev.id === merged.id &&
    prev.email === merged.email &&
    prev.name === merged.name &&
    prev.profession === merged.profession &&
    prev.avatarKey === merged.avatarKey
    ? prev
    : merged;
}

// Same idea for partial updates (avatar / profile edits, another tab):
// only fields present in the patch are touched, and an all-equal patch
// leaves the object identity alone.
function patchUser(user: AuthUser, patch: Partial<AuthUser>): AuthUser {
  const next: AuthUser = { ...user };
  let changed = false;
  if (patch.id !== undefined && patch.id !== next.id) { next.id = patch.id; changed = true; }
  if (patch.email !== undefined && patch.email !== next.email) { next.email = patch.email; changed = true; }
  if (patch.name !== undefined && patch.name !== next.name) { next.name = patch.name; changed = true; }
  if (patch.profession !== undefined && patch.profession !== next.profession) { next.profession = patch.profession; changed = true; }
  if (patch.avatarKey !== undefined && patch.avatarKey !== next.avatarKey) { next.avatarKey = patch.avatarKey; changed = true; }
  return changed ? next : user;
}

// Profile results are only allowed to move the session they were fetched
// for: a response left over from a previous user (or a previous session of
// this same user) must not be read as this session's answer. This replaces
// the old registrationUserIdRef.
function sessionUserId(state: AuthState): string | null {
  return currentSession(state)?.user.id ?? null;
}

export function authReducer(state: AuthState, event: AuthEvent): AuthState {
  switch (event.type) {
    case 'SESSION_LOADED': {
      if (state.phase === 'password_recovery') {
        if (!state.session) {
          return { ...state, session: { phase: 'checking_profile', user: event.user } };
        }
        if (state.session.user.id !== event.user.id) {
          return { ...state, session: { phase: 'checking_profile', user: event.user } };
        }
        const user = mergeUser(state.session.user, event.user);
        return user === state.session.user ? state : { ...state, session: { ...state.session, user } };
      }
      if (isSignedIn(state)) {
        if (state.user.id !== event.user.id) return { phase: 'checking_profile', user: event.user };
        const user = mergeUser(state.user, event.user);
        return user === state.user ? state : { ...state, user };
      }
      // booting (session just confirmed) or signed_out (fresh sign-in).
      // Note the cached user, if any, is deliberately discarded in favour
      // of the session Supabase actually just reported.
      return { phase: 'checking_profile', user: event.user };
    }

    case 'SIGNED_OUT':
      return { phase: 'signed_out' };

    case 'RECOVERY_STARTED': {
      const session: SignedInState | null = isSignedIn(state)
        ? state
        : state.phase === 'password_recovery'
          ? state.session
          : event.user
            ? { phase: 'checking_profile', user: event.user }
            : null;
      return { phase: 'password_recovery', session };
    }

    case 'PROFILE_LOADED': {
      if (sessionUserId(state) !== event.userId) return state;
      return mapSession(state, s => {
        const p = event.profile;
        if (p.status === 'ready') {
          return { phase: 'ready', user: s.user, role: p.role, linkedClinicianId: p.linkedClinicianId };
        }
        return {
          phase: 'registration_incomplete',
          user: s.user,
          role: p.role,
          linkedClinicianId: p.linkedClinicianId,
          reason: p.reason,
        };
      });
    }

    case 'PROFILE_FAILED': {
      if (sessionUserId(state) !== event.userId) return state;
      // Only a check that is still (or again) in flight may fail. A failed
      // *refetch* must not kick an already-ready account into an error
      // screen.
      return mapSession(state, s =>
        s.phase === 'checking_profile' || s.phase === 'profile_error'
          ? { phase: 'profile_error', user: s.user, reason: event.reason }
          : s
      );
    }

    case 'REGISTRATION_COMPLETED':
      // Signup.tsx writes the real role to `profiles` and calls
      // setKnownRole() immediately before this, so `role` is set by now.
      // If it somehow isn't, stay incomplete (→ /signup) rather than
      // entering `ready` without a role.
      return mapSession(state, s =>
        s.phase === 'registration_incomplete' && s.role
          ? { phase: 'ready', user: s.user, role: s.role, linkedClinicianId: s.linkedClinicianId }
          : s
      );

    case 'SET_KNOWN_ROLE':
      return mapSession(state, s => {
        if (s.phase === 'registration_incomplete') {
          return { ...s, role: event.role, linkedClinicianId: event.linkedClinicianId };
        }
        if (s.phase === 'ready') {
          return { ...s, role: event.role, linkedClinicianId: event.linkedClinicianId };
        }
        return s;
      });

    case 'RETRY_PROFILE':
      return mapSession(state, s =>
        s.phase === 'profile_error' ? { phase: 'checking_profile', user: s.user } : s
      );

    case 'BOOT_TIMEOUT':
      // Supabase never reported an initial session within the grace period:
      // treat that as signed out. The cached user, if any, stays display
      // only -- it cannot grant access (issue #70, problem 4).
      return state.phase === 'booting' ? { phase: 'signed_out' } : state;

    case 'USER_PATCHED':
      if (state.phase === 'booting') {
        return state.cachedUser
          ? { ...state, cachedUser: patchUser(state.cachedUser, event.patch) }
          : state;
      }
      return mapSession(state, s => ({ ...s, user: patchUser(s.user, event.patch) }));
  }
}
