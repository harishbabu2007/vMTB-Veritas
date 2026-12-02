import React, { useState, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CheckCircle, ShieldCheck } from 'lucide-react';
import { PasswordInput } from '../components/PasswordInput';
import { validatePasswordRules } from '../components/PasswordStrength';
import { sendWhatsAppOTP, verifyWhatsAppOTPForReset, completePasswordReset } from '../services/whatsappOtp';
import { OtpCodeInput, type OtpCodeInputHandle } from '../components/OtpCodeInput';
import { useOtpFlow } from '../hooks/useOtpFlow';

export function ForgotPassword() {
  const navigate = useNavigate();

  // Multi-step state: 'phone' | 'otp' | 'reset' | 'success'
  const [step, setStep] = useState<'phone' | 'otp' | 'reset' | 'success'>('phone');

  // Form State
  const [countryCode, setCountryCode] = useState('91');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  // Auxiliary State
  const [userId, setUserId] = useState<string | null>(null);
  const [resetToken, setResetToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const otpInputRef = useRef<OtpCodeInputHandle>(null);

  // Clean full phone number
  const getFullPhone = () => {
    const cleanCC = countryCode.replace(/\D/g, '');
    const cleanPN = phoneNumber.replace(/\D/g, '');
    return `${cleanCC}${cleanPN}`;
  };

  // The OTP sub-flow (send / cooldown / digits / verify) is the one shared
  // hook (issue #71); this page keeps its own step machine.
  const otpFlow = useOtpFlow({
    send: (phone) => sendWhatsAppOTP(phone, 'reset'),
    verify: async (otpString) => {
      const res = await verifyWhatsAppOTPForReset({
        phone: getFullPhone(),
        otp: otpString,
      });

      if (!res.success || !res.userId || !res.resetToken) {
        return { success: false, error: res.error || 'Invalid OTP or account not found' };
      }

      setUserId(res.userId);
      setResetToken(res.resetToken);
      setStep('reset');
      return { success: true };
    },
  });

  // STEP 1: Send WhatsApp OTP
  const handleSendOTP = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const cleanPN = phoneNumber.replace(/\D/g, '');
    if (cleanPN.length < 10) {
      setError('Please enter a valid 10-digit phone number');
      return;
    }

    const res = await otpFlow.sendOtp(getFullPhone());
    if (!res.success) {
      setError(res.error || 'Failed to send WhatsApp OTP');
      return;
    }
    setStep('otp');
  };

  // Resend OTP
  const handleResendOTP = async () => {
    if (!otpFlow.canResend || otpFlow.busy) return;
    await otpFlow.resendOtp(getFullPhone());
  };

  // STEP 2: Verify OTP
  const handleVerifyOTP = async (e: React.FormEvent) => {
    e.preventDefault();
    await otpFlow.verifyOtp();
  };

  // STEP 3: Complete Password Reset
  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const passRules = validatePasswordRules(newPassword);
    if (!passRules.isValid) {
      setError('Password must be at least 8 characters long, contain a number, and contain an uppercase letter.');
      return;
    }

    if (newPassword !== confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    if (!userId || !resetToken) {
      setError('Session expired. Please restart password reset.');
      setStep('phone');
      return;
    }

    setLoading(true);
    try {
      const fullPhone = getFullPhone();
      const res = await completePasswordReset({
        userId,
        newPassword,
        resetToken,
        phone: fullPhone,
      });

      if (!res.success) {
        throw new Error(res.error || 'Failed to reset password');
      }

      setStep('success');
      setTimeout(() => {
        navigate('/login');
      }, 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset password');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-bg flex items-center justify-center px-4 py-8">
      <div className="w-full max-w-md">
        <div className="bg-surface rounded-2xl shadow-sm p-8">
          {/* Header */}
          <div className="flex items-center justify-center space-x-3 mb-8">
            <img src="https://i.ibb.co/vxP6Cs3c/logo.png" alt="VMTB" className="h-12 w-auto" />
            <h1 className="text-3xl font-bold text-text">vMTB</h1>
          </div>

          {/* STEP 1: Enter Phone Number */}
          {step === 'phone' && (
            <>
              <h2 className="text-2xl font-semibold text-text mb-2 text-center">
                Reset Your Password
              </h2>
              <p className="text-center mb-8 text-text-muted text-sm">
                Enter your WhatsApp phone number to receive a verification code.
              </p>

              <form onSubmit={handleSendOTP} className="space-y-5">
                <div>
                  <label htmlFor="phoneNumber" className="block text-sm font-medium text-text mb-2">
                    Phone Number (WhatsApp)
                  </label>
                  {/* Side-by-Side Country Code + Phone Input */}
                  <div className="flex gap-2">
                    <div className="relative w-28 flex-shrink-0">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-text-subtle text-sm font-medium">
                        +
                      </span>
                      <input
                        type="text"
                        value={countryCode}
                        onChange={(e) => setCountryCode(e.target.value.replace(/\D/g, ''))}
                        className="w-full pl-7 pr-3 py-2.5 border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary text-sm font-medium text-text"
                        style={{ fontSize: '16px' }}
                        placeholder="91"
                        required
                        disabled={loading || otpFlow.isSending}
                      />
                    </div>
                    <input
                      id="phoneNumber"
                      type="tel"
                      value={phoneNumber}
                      onChange={(e) => setPhoneNumber(e.target.value)}
                      className="w-full px-4 py-2.5 border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary transition text-sm"
                      style={{ fontSize: '16px' }}
                      placeholder="10-digit phone number"
                      required
                      disabled={loading || otpFlow.isSending}
                    />
                  </div>
                </div>

                {error && (
                  <div className="text-sm text-danger bg-danger-bg p-3 rounded-lg">
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading || otpFlow.isSending}
                  className="w-full text-on-solid py-2.5 rounded-lg font-medium transition disabled:opacity-50 disabled:cursor-not-allowed bg-primary-solid hover:bg-primary-solid-hover"
                >
                  {loading || otpFlow.isSending ? 'Sending OTP...' : 'Send WhatsApp OTP'}
                </button>
              </form>
            </>
          )}

          {/* STEP 2: Enter 6-Box OTP */}
          {step === 'otp' && (
            <>
              <div className="flex justify-center mb-4">
                <div className="w-12 h-12 rounded-full bg-status-processing-bg flex items-center justify-center">
                  <ShieldCheck className="w-6 h-6 text-primary" />
                </div>
              </div>
              <h2 className="text-2xl font-semibold text-text mb-2 text-center">
                Verify WhatsApp OTP
              </h2>
              <p className="text-center mb-6 text-text-muted text-sm">
                Enter the 6-digit code sent to your WhatsApp number:<br />
                <span className="font-semibold text-text">+{countryCode} {phoneNumber}</span>
              </p>

              <form onSubmit={handleVerifyOTP} className="space-y-6">
                <div>
                  <label htmlFor="otp-0" className="block text-sm font-medium text-text mb-3 text-center">
                    Enter Verification Code
                  </label>
                  <OtpCodeInput
                    ref={otpInputRef}
                    value={otpFlow.otp}
                    onChange={otpFlow.setOtp}
                    disabled={otpFlow.isVerifying}
                    autoFocus
                    size="md"
                    idPrefix="reset-otp"
                  />
                </div>

                {otpFlow.error && (
                  <div className="text-sm text-danger bg-danger-bg p-3 rounded-lg text-center">
                    {otpFlow.error.message}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={otpFlow.isVerifying || !otpFlow.isComplete}
                  className="w-full text-on-solid py-2.5 rounded-lg font-medium transition disabled:opacity-50 disabled:cursor-not-allowed bg-primary-solid hover:bg-primary-solid-hover"
                >
                  {otpFlow.isVerifying ? 'Verifying...' : 'Verify OTP'}
                </button>

                <div className="text-center pt-2">
                  {otpFlow.cooldown > 0 ? (
                    <p className="text-xs text-text-muted">
                      Resend code in <span className="font-semibold text-text">{otpFlow.cooldown}s</span>
                    </p>
                  ) : (
                    <button
                      type="button"
                      onClick={handleResendOTP}
                      disabled={otpFlow.busy}
                      className="text-xs font-semibold text-link hover:underline focus:outline-none"
                    >
                      Resend WhatsApp OTP
                    </button>
                  )}
                </div>
              </form>
            </>
          )}

          {/* STEP 3: Enter New Password */}
          {step === 'reset' && (
            <>
              <h2 className="text-2xl font-semibold text-text mb-2 text-center">
                Set New Password
              </h2>
              <p className="text-center mb-6 text-text-muted text-sm">
                Create a new secure password for your vMTB account.
              </p>

              <form onSubmit={handleResetPassword} className="space-y-5">
                <div>
                  <label htmlFor="newPassword" className="block text-sm font-medium text-text mb-2">
                    New Password
                  </label>
                  <PasswordInput
                    id="newPassword"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Min. 8 chars, 1 number, 1 uppercase"
                    required
                    disabled={loading}
                    showStrength={true}
                  />
                </div>

                <div>
                  <label htmlFor="confirmPassword" className="block text-sm font-medium text-text mb-2">
                    Confirm New Password
                  </label>
                  <PasswordInput
                    id="confirmPassword"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Re-enter new password"
                    required
                    disabled={loading}
                  />
                </div>

                {error && (
                  <div className="text-sm text-danger bg-danger-bg p-3 rounded-lg">
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full text-on-solid py-2.5 rounded-lg font-medium transition disabled:opacity-50 disabled:cursor-not-allowed bg-primary-solid hover:bg-primary-solid-hover"
                >
                  {loading ? 'Updating Password...' : 'Reset Password'}
                </button>
              </form>
            </>
          )}

          {/* STEP 4: Success Message */}
          {step === 'success' && (
            <div className="text-center py-4">
              <div className="inline-flex items-center justify-center bg-success-bg-strong rounded-full mb-6 w-16 h-16">
                <CheckCircle className="text-success w-8 h-8" />
              </div>
              <h2 className="text-2xl font-semibold text-text mb-2">
                Password Reset Successful!
              </h2>
              <p className="text-text-muted mb-6 text-sm">
                Your password has been updated successfully. Redirecting you to the login page...
              </p>
            </div>
          )}

          {/* Footer Back to Login Link */}
          {step !== 'success' && (
            <div className="mt-8 text-center">
              <Link
                to="/login"
                className="text-sm font-medium text-text-muted hover:text-text transition"
              >
                ← Back to Login
              </Link>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
