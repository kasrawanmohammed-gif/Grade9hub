import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { MultiFactorInfo, RecaptchaVerifier } from 'firebase/auth';
import { AlertCircle, CheckCircle2, ShieldCheck, Smartphone, Trash2 } from 'lucide-react';
import { useLanguage } from '../contexts/LanguageContext';
import { formatMsg } from '../i18n/translations';
import { auth } from '../lib/firebase';
import {
  createMfaRecaptchaVerifier,
  enrollMfaPhoneFactor,
  getEnrolledMfaFactors,
  sendMfaEnrollmentSms,
  unenrollMfaFactor,
} from '../lib/cloudAccounts';

const E164_PHONE_REGEX = /^\+[1-9]\d{6,14}$/;

function getFactorPhoneLabel(factor: MultiFactorInfo): string {
  const rec = factor as { phoneNumber?: unknown; displayName?: unknown };
  if (typeof rec.phoneNumber === 'string' && rec.phoneNumber.trim()) {
    return rec.phoneNumber.trim();
  }
  if (typeof rec.displayName === 'string' && rec.displayName.trim()) {
    return rec.displayName.trim();
  }
  return 'Phone SMS';
}

export const TwoFactorAuthCard: React.FC = () => {
  const { t, dir } = useLanguage();
  const rawId = useId();
  const recaptchaId = `mfa-enroll-recaptcha-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const verifierRef = useRef<RecaptchaVerifier | null>(null);

  const [factors, setFactors] = useState<MultiFactorInfo[]>(() => getEnrolledMfaFactors());
  const [phoneInput, setPhoneInput] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [verificationId, setVerificationId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [enrolling, setEnrolling] = useState(false);
  const [removingUid, setRemovingUid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const fbUser = auth.currentUser;
  const canEnroll = Boolean(fbUser && fbUser.emailVerified);

  const clearVerifier = useCallback(() => {
    const existing = verifierRef.current;
    verifierRef.current = null;
    if (existing) {
      try {
        existing.clear();
      } catch {
        // ignore cleanup error
      }
    }
    if (typeof document !== 'undefined') {
      const container = document.getElementById(recaptchaId);
      if (container) {
        container.innerHTML = '';
      }
    }
  }, [recaptchaId]);

  useEffect(() => {
    setFactors(getEnrolledMfaFactors());
    return () => {
      clearVerifier();
    };
  }, [clearVerifier, fbUser?.uid]);

  const mapEnrollError = (err: unknown, fallback: string): string => {
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : '';
    if (code === 'auth/requires-recent-login') {
      return t.auth.mfaRequiresRecentLogin;
    }
    if (code === 'auth/unverified-email') {
      return t.auth.mfaEmailVerifyNeeded;
    }
    if (code === 'auth/invalid-phone-number') {
      return t.auth.mfaInvalidPhone;
    }
    if (code === 'auth/invalid-verification-code') {
      return t.auth.mfaInvalidCode;
    }
    if (code === 'auth/too-many-requests') {
      return 'Too many attempts. Please wait a few minutes and try again.';
    }
    return err instanceof Error && err.message ? err.message : fallback;
  };

  const handleSendEnrollmentSms = async () => {
    setError(null);
    setStatus(null);
    const cleaned = phoneInput.replace(/[\s()-]/g, '');
    if (!E164_PHONE_REGEX.test(cleaned)) {
      setError(t.auth.mfaInvalidPhone);
      return;
    }
    setSending(true);
    try {
      clearVerifier();
      const verifier = createMfaRecaptchaVerifier(recaptchaId, 'invisible');
      verifierRef.current = verifier;
      const nextId = await sendMfaEnrollmentSms(cleaned, verifier);
      setPhoneInput(cleaned);
      setVerificationId(nextId);
      setOtpCode('');
      setStatus(formatMsg(t.auth.mfaCodeSentNotice, { phone: cleaned }));
    } catch (err) {
      clearVerifier();
      setError(mapEnrollError(err, 'Could not send verification SMS.'));
    } finally {
      setSending(false);
    }
  };

  const handleConfirmEnrollment = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setStatus(null);
    if (!verificationId) {
      await handleSendEnrollmentSms();
      return;
    }
    const cleanCode = otpCode.replace(/\D/g, '');
    if (cleanCode.length !== 6) {
      setError(t.auth.mfaInvalidCode);
      return;
    }
    setEnrolling(true);
    try {
      await enrollMfaPhoneFactor(verificationId, cleanCode, phoneInput);
      clearVerifier();
      setVerificationId(null);
      setOtpCode('');
      setPhoneInput('');
      setFactors(getEnrolledMfaFactors());
      setStatus(t.auth.mfaEnrolledSuccess);
    } catch (err) {
      setError(mapEnrollError(err, t.auth.mfaInvalidCode));
    } finally {
      setEnrolling(false);
    }
  };

  const handleRemoveFactor = async (factor: MultiFactorInfo) => {
    setError(null);
    setStatus(null);
    setRemovingUid(factor.uid);
    try {
      await unenrollMfaFactor(factor);
      setFactors(getEnrolledMfaFactors());
      setStatus(t.auth.mfaRemovedSuccess);
    } catch (err) {
      setError(mapEnrollError(err, 'Could not remove this phone number.'));
    } finally {
      setRemovingUid(null);
    }
  };

  return (
    <div className="rounded-2xl bg-white border border-[#E6DFD5] p-6 space-y-4" dir={dir}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <span className="w-9 h-9 rounded-xl bg-[#FBF4DF] border border-[#E5B742]/40 flex items-center justify-center shrink-0">
            <ShieldCheck className="w-5 h-5 text-[#6B1118]" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-bold text-[#1C1917]">{t.auth.mfaSettingsTitle}</h3>
              <span
                className={`rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                  factors.length > 0
                    ? 'bg-[#ECFDF5] text-[#065F46] border border-[#059669]/30'
                    : 'bg-[#FAF8F5] text-[#57534E] border border-[#E6DFD5]'
                }`}
              >
                {factors.length > 0 ? t.auth.mfaEnrolledBadge : t.auth.mfaNotEnrolledBadge}
              </span>
            </div>
            <p className="text-xs text-[#57534E] mt-1">{t.auth.mfaSettingsSubtitle}</p>
          </div>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2] px-3 py-2 text-xs text-[#991B1B]"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {status && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-xl border border-[#059669]/30 bg-[#ECFDF5] px-3 py-2 text-xs text-[#065F46]"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{status}</span>
        </div>
      )}

      {factors.length > 0 && (
        <div className="space-y-2">
          {factors.map((factor) => (
            <div
              key={factor.uid}
              className="flex items-center justify-between gap-3 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <Smartphone className="w-4 h-4 text-[#6B1118] shrink-0" />
                <span className="text-xs sm:text-sm font-semibold text-[#1C1917] truncate" dir="ltr">
                  {getFactorPhoneLabel(factor)}
                </span>
              </div>
              <button
                type="button"
                disabled={removingUid === factor.uid}
                onClick={() => void handleRemoveFactor(factor)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#DC2626]/30 bg-white px-2.5 py-1.5 text-xs font-semibold text-[#991B1B] hover:bg-[#FEF2F2] disabled:opacity-60 cursor-pointer shrink-0"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>
                  {removingUid === factor.uid ? t.auth.mfaRemovingBtn : t.auth.mfaRemoveBtn}
                </span>
              </button>
            </div>
          ))}
        </div>
      )}

      {!canEnroll ? (
        <p className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5 text-xs text-[#57534E]">
          {t.auth.mfaEmailVerifyNeeded}
        </p>
      ) : (
        <form onSubmit={handleConfirmEnrollment} className="space-y-3">
          <div id={recaptchaId} />
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2.5 items-end">
            <div>
              <label className="block text-xs font-semibold text-[#1C1917] mb-1">
                {t.auth.mfaPhoneLabel}
              </label>
              <input
                type="tel"
                value={phoneInput}
                onChange={(e) => setPhoneInput(e.target.value)}
                placeholder={t.auth.mfaPhonePlaceholder}
                disabled={sending || enrolling || Boolean(verificationId)}
                dir="ltr"
                className="w-full rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5 text-sm text-[#1C1917] focus:outline-none focus:border-[#6B1118]"
              />
            </div>
            {!verificationId && (
              <button
                type="button"
                onClick={() => void handleSendEnrollmentSms()}
                disabled={sending || !phoneInput.trim()}
                className="rounded-xl bg-[#6B1118] px-4 py-2.5 text-xs font-semibold text-white hover:bg-[#530D12] disabled:opacity-60 cursor-pointer min-h-[42px] whitespace-nowrap"
              >
                {sending ? t.auth.mfaSendingCode : t.auth.mfaEnrollBtn}
              </button>
            )}
          </div>

          {verificationId && (
            <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-3.5 space-y-2.5">
              <label className="block text-xs font-semibold text-[#1C1917]">
                {t.auth.mfaCodeLabel}
              </label>
              <div className="flex flex-col sm:flex-row gap-2.5">
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="123456"
                  dir="ltr"
                  className="flex-1 rounded-xl border border-[#E6DFD5] bg-white px-4 py-2 text-center text-base font-bold tracking-[0.35em] text-[#1C1917] focus:outline-none focus:border-[#6B1118]"
                />
                <button
                  type="submit"
                  disabled={enrolling || otpCode.length !== 6}
                  className="rounded-xl bg-[#6B1118] px-4 py-2.5 text-xs font-semibold text-white hover:bg-[#530D12] disabled:opacity-60 cursor-pointer min-h-[42px] whitespace-nowrap"
                >
                  {enrolling ? t.auth.mfaVerifying : t.auth.mfaVerifyBtn}
                </button>
              </div>
              <div className="flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => void handleSendEnrollmentSms()}
                  disabled={sending || enrolling}
                  className="text-xs font-semibold text-[#6B1118] hover:underline disabled:opacity-50 cursor-pointer"
                >
                  {sending ? t.auth.mfaSendingCode : t.auth.mfaResendCodeBtn}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    clearVerifier();
                    setVerificationId(null);
                    setOtpCode('');
                    setError(null);
                  }}
                  disabled={enrolling}
                  className="text-xs font-semibold text-[#57534E] hover:text-[#1C1917] cursor-pointer"
                >
                  {t.auth.mfaCancelBtn}
                </button>
              </div>
            </div>
          )}
        </form>
      )}
    </div>
  );
};
