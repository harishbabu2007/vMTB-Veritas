import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * The single OTP flow for every WhatsApp one-time-code screen (issue #71).
 *
 * The flow used to be written out five times, each copy with its own
 * `otp[6]`, `loading`, `error`, `resendCooldown` and step variable -- and
 * two different cooldown implementations. This hook is the one copy: an
 * explicit state machine instead of the same state spread over four
 * variables.
 *
 *   idle → sending → sent (cooldownUntil) → verifying → verified | error(kind)
 *
 * The screens keep their own outer step/navigation state and their own
 * toasts; what they delegate here is the OTP sub-flow: the six digits, the
 * send/verify calls, the resend cooldown and the classified error.
 */

export type OtpStatus = 'idle' | 'sending' | 'sent' | 'verifying' | 'verified' | 'error';

/**
 * Why verification failed, as a machine-readable kind. The `message` stays
 * the source of truth for what the user reads; the kind exists so screens
 * can react differently (e.g. an expired code offering a resend) without
 * string-matching the server's wording in five places.
 */
export type OtpErrorKind =
  | 'wrong_code'
  | 'expired'
  | 'too_many_attempts'
  | 'incomplete'
  | 'network';

export interface OtpFlowError {
  kind: OtpErrorKind;
  message: string;
}

export interface OtpSendResult {
  success: boolean;
  error?: string;
  code?: string;
}

export interface OtpVerifyResult {
  success: boolean;
  error?: string;
}

export interface OtpFlowOptions {
  /** Sends the code. Bound by the screen to its phone number and purpose. */
  send: (phone: string) => Promise<OtpSendResult>;
  /** Verifies the 6-digit code. Bound by the screen to its verify action. */
  verify: (otp: string) => Promise<OtpVerifyResult>;
  /** Resend cooldown in seconds. Defaults to 60, matching the server. */
  cooldownSeconds?: number;
}

const EMPTY_OTP = ['', '', '', '', '', ''] as const;

/**
 * Maps the server's wording onto an error kind. Deliberately lenient: an
 * unrecognised message becomes `network`, because the only safe assumption
 * about an unknown failure is "not a wrong code, try again later".
 */
export function classifyOtpError(message: string): OtpErrorKind {
  const m = message.toLowerCase();
  if (m.includes('expired')) return 'expired';
  if (m.includes('maximum') || m.includes('attempts exceeded') || m.includes('too many')) {
    return 'too_many_attempts';
  }
  if (
    m.includes('incorrect') ||
    m.includes('wrong') ||
    m.includes('invalid otp') ||
    m.includes('already been used') ||
    m.includes('no pending otp')
  ) {
    return 'wrong_code';
  }
  return 'network';
}

function toError(message: string, fallback: string): OtpFlowError {
  const text = message || fallback;
  return { kind: classifyOtpError(text), message: text };
}

export function useOtpFlow(options: OtpFlowOptions) {
  const [status, setStatus] = useState<OtpStatus>('idle');
  const [otp, setOtpState] = useState<string[]>([...EMPTY_OTP]);
  const [error, setError] = useState<OtpFlowError | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [cooldown, setCooldown] = useState(0);

  // The options are read at call time, not capture time: screens recreate
  // these closures every render (they close over the current phone number,
  // form values and navigate), and a handler must see the latest one.
  const optionsRef = useRef(options);
  const otpRef = useRef(otp);
  const cooldownRef = useRef(0);
  useEffect(() => {
    optionsRef.current = options;
    otpRef.current = otp;
    cooldownRef.current = cooldown;
  });

  // One cooldown implementation for all five screens: a timestamp, ticked
  // down by a single interval. (The old copies disagreed -- a setTimeout
  // chain in three screens, a setInterval in another.)
  useEffect(() => {
    if (cooldownUntil <= Date.now()) {
      setCooldown(0);
      return;
    }
    const tick = () =>
      setCooldown(Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000)));
    tick();
    const id = setInterval(tick, 500);
    return () => clearInterval(id);
  }, [cooldownUntil]);

  const startCooldown = useCallback(() => {
    const seconds = optionsRef.current.cooldownSeconds ?? 60;
    setCooldownUntil(Date.now() + seconds * 1000);
    setCooldown(seconds);
  }, []);

  const setOtp = useCallback((digits: string[]) => {
    setOtpState(digits);
  }, []);

  const sendOtp = useCallback(
    async (phone: string): Promise<OtpSendResult> => {
      setStatus('sending');
      setError(null);
      try {
        const result = await optionsRef.current.send(phone);
        if (!result.success) {
          setError(toError(result.error || '', 'Failed to send OTP. Please try again.'));
          setStatus('error');
          return result;
        }
        setOtpState([...EMPTY_OTP]);
        startCooldown();
        setStatus('sent');
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to send OTP. Please try again.';
        setError(toError(message, 'Failed to send OTP. Please try again.'));
        setStatus('error');
        return { success: false, error: message };
      }
    },
    [startCooldown]
  );

  const resendOtp = useCallback(
    async (phone: string): Promise<OtpSendResult> => {
      if (cooldownRef.current > 0) {
        return { success: false, error: 'Please wait before requesting another code.' };
      }
      return sendOtp(phone);
    },
    [sendOtp]
  );

  const verifyOtp = useCallback(async (): Promise<OtpVerifyResult> => {
    const code = otpRef.current.join('');
    if (code.length !== 6) {
      const failure: OtpFlowError = {
        kind: 'incomplete',
        message: 'Please enter the complete 6-digit OTP',
      };
      setError(failure);
      setStatus('error');
      return { success: false, error: failure.message };
    }

    setStatus('verifying');
    setError(null);
    try {
      const result = await optionsRef.current.verify(code);
      if (!result.success) {
        setError(toError(result.error || '', 'The OTP entered is incorrect. Please try again.'));
        setStatus('error');
        return result;
      }
      setStatus('verified');
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'OTP verification failed';
      setError(toError(message, 'The OTP entered is incorrect. Please try again.'));
      setStatus('error');
      return { success: false, error: message };
    }
  }, []);

  /** Back to idle: digits, error and cooldown cleared. */
  const reset = useCallback(() => {
    setOtpState([...EMPTY_OTP]);
    setError(null);
    setStatus('idle');
    setCooldownUntil(0);
    setCooldown(0);
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return {
    status,
    otp,
    setOtp,
    error,
    clearError,
    cooldown,
    canResend: cooldown === 0,
    isComplete: otp.join('').length === 6,
    isSending: status === 'sending',
    isVerifying: status === 'verifying',
    busy: status === 'sending' || status === 'verifying',
    sendOtp,
    resendOtp,
    verifyOtp,
    reset,
  };
}

export type OtpFlow = ReturnType<typeof useOtpFlow>;
