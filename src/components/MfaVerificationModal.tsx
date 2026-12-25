import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { MultiFactorResolver, RecaptchaVerifier } from 'firebase/auth';
import { AlertCircle, CheckCircle2, ShieldCheck, Smartphone, X } from 'lucide-react';
import { useLanguage } from '../contexts/LanguageContext';
import { formatMsg } from '../i18n/translations';
import {
  completeMfaSignInWithCode,
  createMfaRecaptchaVerifier,
  sendMfaSignInSms,
  SocialAuthIdentity,
} from '../lib/cloudAccounts';
import { useModalScrollLock } from '../lib/modalScrollLock';

interface MfaVerificationModalProps {
  resolver: MultiFactorResolver;
  onVerified: (identity: SocialAuthIdentity) => Promise<void> | void;
  onCancel: () => void;
}

function getHintDisplayPhone(hint: MultiFactorResolver['hints'][number]): string {
  const rec = hint as { phoneNumber?: unknown; displayName?: unknown };
  if (typeof rec.phoneNumber === 'string' && rec.phoneNumber.trim()) {
    return rec.phoneNumber.trim();
  }
  if (typeof rec.displayName === 'string' && rec.displayName.trim()) {
    return rec.displayName.trim();
  }
  return 'SMS';
}

function extractMfaErrorMessage(err: unknown, fallback: string): string {
  const code =
    typeof (err as { code?: unknown })?.code === 'string'
      ? (err as { code: string }).code
      : '';
  if (code === 'auth/invalid-verification-code') {
    return 'Invalid 6-digit verification code. Please double-check the SMS and try again.';
  }
  if (code === 'auth/code-expired' || code === 'auth/session-expired') {
    return 'This verification code has expired. Tap Resend code to receive a new SMS.';
  }
  if (code === 'auth/too-many-requests') {
    return 'Too many verification attempts. Please wait a few minutes and try again.';
  }
  if (code === 'auth/captcha-check-failed') {
    return 'reCAPTCHA verification failed. Please reload or try again.';
  }
  if (code === 'auth/unauthorized-domain') {
    return 'This domain is not authorized for SMS verification in Firebase Authentication.';
  }
  return err instanceof Error && err.message ? err.message : fallback;
}

export const MfaVerificationModal: React.FC<MfaVerificationModalProps> = ({
  resolver,
  onVerified,
  onCancel,
}) => {
  useModalScrollLock(true);
  const { t, dir } = useLanguage();
  const rawId = useId();
  const recaptchaId = `mfa-signin-recaptcha-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const verifierRef = useRef<RecaptchaVerifier | null>(null);
  const [selectedHintIndex, setSelectedHintIndex] = useState(0);
  const [verificationId, setVerificationId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const hints = resolver.hints || [];
  const activeHint = hints[selectedHintIndex] || hints[0];
  const activePhoneLabel = activeHint ? getHintDisplayPhone(activeHint) : 'SMS';

  const clearVerifier = useCallback(() => {
    const existing = verifierRef.current;
    verifierRef.current = null;
    if (existing) {
      try {
        existing.clear();
      } catch {
        // ignore recaptcha teardown errors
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
    return () => {
      clearVerifier();
    };
  }, [clearVerifier]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !verifying) {
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onCancel, verifying]);

  const handleSendSms = async () => {
    setError(null);
    setNotice(null);
    setSending(true);
    try {
      clearVerifier();
      const verifier = createMfaRecaptchaVerifier(recaptchaId, 'invisible');
      verifierRef.current = verifier;
      const nextVerificationId = await sendMfaSignInSms(resolver, selectedHintIndex, verifier);
      setVerificationId(nextVerificationId);
      setCode('');
      setNotice(formatMsg(t.auth.mfaCodeSentNotice, { phone: activePhoneLabel }));
    } catch (err) {
      clearVerifier();
      setError(extractMfaErrorMessage(err, 'Could not send SMS verification code.'));
    } finally {
      setSending(false);
    }
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanCode = code.replace(/\D/g, '');
    if (!verificationId) {
      await handleSendSms();
      return;
    }
    if (cleanCode.length !== 6) {
      setError(t.auth.mfaInvalidCode);
      return;
    }
    setVerifying(true);
    try {
      const identity = await completeMfaSignInWithCode(resolver, verificationId, cleanCode);
      clearVerifier();
      await onVerified(identity);
    } catch (err) {
      setError(extractMfaErrorMessage(err, t.auth.mfaInvalidCode));
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="mfa-verification-title"
      dir={dir}
      onClick={(e) => {
        if (e.target === e.currentTarget && !verifying) onCancel();
      }}
    >
      <div className="w-full max-w-md rounded-2xl bg-white border border-[#E6DFD5] shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 bg-[#6B1118] px-5 py-4 text-white">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-9 h-9 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5 text-[#E5B742]" />
            </span>
            <div className="min-w-0">
              <h2 id="mfa-verification-title" className="text-base font-bold truncate">
                {t.auth.mfaModalTitle}
              </h2>
              <p className="text-[11px] text-white/80 truncate">{activePhoneLabel}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={verifying}
            aria-label={t.auth.mfaCancelBtn}
            className="w-9 h-9 rounded-xl bg-white/10 hover:bg-white/20 flex items-center justify-center text-white transition-colors cursor-pointer disabled:opacity-50 shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleVerify} className="p-5 space-y-4 overflow-y-auto bg-[#FAF8F5]">
          <p className="text-xs sm:text-sm text-[#57534E] leading-relaxed">
            {t.auth.mfaModalSubtitle}
          </p>

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#991B1B]"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {notice && (
            <div
              role="status"
              className="flex items-start gap-2 rounded-xl border border-[#059669]/30 bg-[#ECFDF5] px-3 py-2.5 text-xs text-[#065F46]"
            >
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{notice}</span>
            </div>
          )}

          {hints.length > 1 && (
            <div className="space-y-1.5">
              <label className="block text-xs font-semibold text-[#1C1917]">
                {t.auth.mfaPhoneHintLabel}
              </label>
              <select
                value={selectedHintIndex}
                onChange={(e) => {
                  setSelectedHintIndex(Number(e.target.value));
                  setVerificationId(null);
                  setNotice(null);
                  setError(null);
                }}
                disabled={sending || verifying}
                dir="ltr"
                className="w-full rounded-xl border border-[#E6DFD5] bg-white px-3.5 py-2.5 text-sm text-[#1C1917] focus:outline-none focus:border-[#6B1118]"
              >
                {hints.map((hint, idx) => (
                  <option key={hint.uid || idx} value={idx}>
                    {getHintDisplayPhone(hint)}
                  </option>
                ))}
              </select>
            </div>
          )}

          {hints.length === 1 && (
            <div className="flex items-center gap-2.5 rounded-xl border border-[#E6DFD5] bg-white px-3.5 py-2.5">
              <Smartphone className="w-4 h-4 text-[#6B1118] shrink-0" />
              <div className="min-w-0">
                <p className="text-[11px] font-semibold text-[#57534E]">
                  {t.auth.mfaPhoneHintLabel}
                </p>
                <p className="text-sm font-bold text-[#1C1917] truncate" dir="ltr">
                  {activePhoneLabel}
                </p>
              </div>
            </div>
          )}

          <div id={recaptchaId} />

          {!verificationId ? (
            <button
              type="button"
              onClick={() => void handleSendSms()}
              disabled={sending}
              className="w-full rounded-xl bg-[#6B1118] py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] transition-colors disabled:opacity-60 cursor-pointer min-h-[44px]"
            >
              {sending ? t.auth.mfaSendingCode : t.auth.mfaSendCodeBtn}
            </button>
          ) : (
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-[#1C1917] mb-1">
                  {t.auth.mfaCodeLabel}
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="123456"
                  dir="ltr"
                  autoFocus
                  className="w-full rounded-xl border border-[#E6DFD5] bg-white px-4 py-3 text-center text-lg font-bold tracking-[0.45em] text-[#1C1917] focus:outline-none focus:border-[#6B1118] focus:ring-2 focus:ring-[#6B1118]/15"
                />
              </div>

              <button
                type="submit"
                disabled={verifying || code.length !== 6}
                className="w-full rounded-xl bg-[#6B1118] py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] transition-colors disabled:opacity-60 cursor-pointer min-h-[44px]"
              >
                {verifying ? t.auth.mfaVerifying : t.auth.mfaVerifyBtn}
              </button>

              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={() => void handleSendSms()}
                  disabled={sending || verifying}
                  className="text-xs font-semibold text-[#6B1118] hover:underline disabled:opacity-50 cursor-pointer"
                >
                  {sending ? t.auth.mfaSendingCode : t.auth.mfaResendCodeBtn}
                </button>
                <button
                  type="button"
                  onClick={onCancel}
                  disabled={verifying}
                  className="text-xs font-semibold text-[#57534E] hover:text-[#1C1917] cursor-pointer"
                >
                  {t.auth.mfaCancelBtn}
                </button>
              </div>
            </div>
          )}
        </form>
      </div>
    </div>
  );
};
