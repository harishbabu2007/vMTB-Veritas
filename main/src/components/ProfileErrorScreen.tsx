import { useAuth } from '../context/AuthContext';
import type { ProfileErrorReason } from '../auth/authState';

// The `profile_error` state's screen (issue #70, suggested fix 2): a
// profile read that failed -- or a row with no role -- lands here with a
// retry, instead of being mistaken for an unfinished signup and bounced to
// /signup.
//
// Semantic colour tokens only (project rule).
export function ProfileErrorScreen({ reason }: { reason: ProfileErrorReason }) {
  const { retryProfileLoad } = useAuth();

  const title = reason === 'missing_role' ? 'Your account has a problem' : "Couldn't load your account";
  const detail =
    reason === 'missing_role'
      ? 'Your profile has no role assigned, so we can’t work out which pages you can open. Please contact your administrator.'
      : 'We couldn’t reach your profile. This is usually a temporary network problem — your account is fine.';

  return (
    <div className="min-h-screen flex items-center justify-center bg-bg px-4">
      <div className="w-full max-w-md bg-surface rounded-2xl shadow-sm p-8 text-center">
        <h1 className="text-2xl font-semibold text-text mb-3">{title}</h1>
        <p className="text-text-muted text-sm mb-6">{detail}</p>
        <button
          type="button"
          onClick={retryProfileLoad}
          className="w-full text-on-solid py-2.5 rounded-lg font-medium transition disabled:opacity-50 disabled:cursor-not-allowed bg-primary-solid hover:bg-primary-solid-hover"
        >
          Retry
        </button>
      </div>
    </div>
  );
}
