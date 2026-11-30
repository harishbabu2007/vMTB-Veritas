import { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth, UserRole } from '../context/AuthContext';
import { decideRoute } from '../auth/routeDecision';
import { ProfileErrorScreen } from './ProfileErrorScreen';

// Where each role lands at its own "home" -- the single definition lives
// with the routing logic (auth/routeDecision.ts's decideRoute uses it
// too); re-exported here because that's where callers have always imported
// it from.
export { roleHomePath } from '../auth/authState';

// A clinician sees the bare paths, an SDC sees `/sdc/*`, an MTB Expert sees
// `/mtb-exp/*`. Every page component shared across all three prefixes
// (Layout's nav links, MTBs/MTBDetail/ViewCase's internal navigate calls)
// must prepend this to any same-app path it builds.
export function useRolePrefix(): '' | '/sdc' | '/mtb-exp' {
  const { role } = useAuth();
  if (role === 'site_data_coordinator') return '/sdc';
  if (role === 'mtb_expert') return '/mtb-exp';
  return '';
}

function LoadingScreen() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-bg">
      <div className="text-text-muted font-medium animate-pulse">Loading...</div>
    </div>
  );
}

// Supersedes ProtectedRoute: performs the same auth/registration checks,
// then additionally requires the signed-in account's role to be one of
// `allowedRoles` -- redirecting to that role's own home otherwise, so a
// clinician can never be served an /sdc or /mtb-exp page (or vice versa)
// by typed URL, bookmark, or back button.
//
// The actual decision is made by the single shared decideRoute() (issue
// #70): this component only renders what it says, same as AuthRedirect in
// App.tsx, so the two can no longer drift apart.
export function RoleRoute({ allowedRoles, children }: { allowedRoles: UserRole[]; children: ReactNode }) {
  const { authState } = useAuth();
  const location = useLocation();

  const decision = decideRoute(authState, location, allowedRoles);

  switch (decision.kind) {
    case 'loading':
      return <LoadingScreen />;
    case 'retry':
      // Signed in, profile couldn't be loaded: retry screen, never /signup.
      return <ProfileErrorScreen reason={decision.reason} />;
    case 'render':
      return <>{children}</>;
    case 'redirect':
      // Signed out: remember where they were heading so login can bring
      // them back after signing in.
      if (decision.to === '/login') {
        return <Navigate to="/login" replace state={{ from: location }} />;
      }
      return <Navigate to={decision.to} replace />;
  }
}
