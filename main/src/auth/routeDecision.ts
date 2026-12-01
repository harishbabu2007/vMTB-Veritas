// One routing function for the sign-in gate (issue #70).
//
// The chain "signed in? profile loaded? registration finished? role
// allowed?" used to be written twice -- App.tsx's AuthRedirect and
// RoleRoute.tsx -- and the two copies had already drifted (only one knew
// about password recovery, only the other checked allowed roles). Every
// guard now asks this single function what to do.

import type { AuthState, SignedInState, UserRole, ProfileErrorReason } from './authState';
import { roleHomePath } from './authState';

export type RouteDecision =
  | { kind: 'loading' }
  | { kind: 'retry'; reason: ProfileErrorReason }
  | { kind: 'render' }
  | { kind: 'redirect'; to: string; replace?: boolean };

export interface RouteLocation {
  pathname: string;
  hash: string;
}

// `allowedRoles` present  → RoleRoute: render only if the role matches.
// `allowedRoles` omitted  → AuthRedirect (root `/`): never renders, always
//                           sends the visitor to their role's home (or
//                           /login when signed out), as before.
export function decideRoute(
  state: AuthState,
  location: RouteLocation,
  allowedRoles?: UserRole[]
): RouteDecision {
  // Still waiting for Supabase's initial session -- same "Loading..." the
  // guards always showed first, including on /reset-password (checking
  // the recovery hash before the session is known is what the old cached-
  // user skip in AuthContext guarded against).
  if (state.phase === 'booting') return { kind: 'loading' };

  // Recovery hash in the URL: let the reset page stay up even before the
  // PASSWORD_RECOVERY event fires (prevents redirect before the event).
  if (location.pathname === '/reset-password' && location.hash.includes('access_token')) {
    return { kind: 'render' };
  }

  if (state.phase === 'password_recovery') {
    // Allow the user to stay on /reset-password during password recovery.
    if (location.pathname === '/reset-password') return { kind: 'render' };
    // Recovery link with no session behind it: only /reset-password is
    // interesting, everything else is the login page.
    if (!state.session) return { kind: 'redirect', to: '/login' };
    return decideSignedIn(state.session, allowedRoles);
  }

  if (state.phase === 'signed_out') return { kind: 'redirect', to: '/login' };

  return decideSignedIn(state, allowedRoles);
}

function decideSignedIn(session: SignedInState, allowedRoles?: UserRole[]): RouteDecision {
  switch (session.phase) {
    case 'checking_profile':
      // Profile request in flight -- never guess (an abandoned Google
      // signup must not flash through to /my-cases here).
      return { kind: 'loading' };

    case 'profile_error':
      // Signed in, profile couldn't be loaded: show the retry screen.
      // Never /signup -- a flaky connection is not an unfinished signup.
      return { kind: 'retry', reason: session.reason };

    case 'registration_incomplete':
      // Signed in but WhatsApp never verified -- send them back to pick up
      // signup where they left off, not into the app.
      return { kind: 'redirect', to: '/signup', replace: true };

    case 'ready':
      if (allowedRoles && !allowedRoles.includes(session.role)) {
        // Wrong role for this URL (typed URL, bookmark, back button):
        // redirect to that role's own home.
        return { kind: 'redirect', to: roleHomePath(session.role), replace: true };
      }
      if (!allowedRoles) {
        // Root `/` (AuthRedirect): always send an authenticated visitor
        // to their role's home.
        return { kind: 'redirect', to: roleHomePath(session.role) };
      }
      return { kind: 'render' };
  }
}
