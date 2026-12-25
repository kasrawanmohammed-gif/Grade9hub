import React, { useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  RefreshCw,
  Send,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import type { AppLanguage } from '../i18n/translations';
import type { FcmRegistrationDiagnostic } from '../lib/fcmClient';
import type { PushTestDiagnosticResult } from '../hooks/usePushNotifications';

interface PushDiagnosticsCardProps {
  lang: AppLanguage;
  supported: boolean;
  permission: NotificationPermission;
  isSubscribed: boolean;
  subscriptionCount: number;
  swState: 'unknown' | 'active' | 'missing';
  vapidMissing: boolean;
  serverVapidSource: string | null;
  fcmDiagnostic: FcmRegistrationDiagnostic;
  busy: boolean;
  testBusy: boolean;
  error: string | null;
  lastTestDiagnostic: PushTestDiagnosticResult | null;
  onEnablePush: () => Promise<boolean>;
  onSendTestPush: () => Promise<boolean>;
  onRefresh: () => Promise<void>;
}

const LABELS = {
  en: {
    title: 'Push Notification Diagnostics (My Device)',
    subtitle: 'Check permission, Service Worker, FCM token status, and send a test alert to your device.',
    permission: 'Permission',
    serviceWorker: 'Service Worker',
    webPushSubs: 'Saved Devices',
    fcmToken: 'FCM Token',
    vapidSource: 'VAPID Key',
    enablePush: 'Enable Push',
    refresh: 'Refresh Token & Status',
    testBtn: 'Test Push to My Device',
    sending: 'Sending…',
    logTitle: 'Latest Diagnostic Log',
    active: 'Active',
    missing: 'Missing',
    registered: 'Registered',
    notRegistered: 'Not Registered',
    noLogYet: 'Click "Test Push to My Device" to check delivery and capture errors.',
    deliveryOk: 'Test push delivered successfully',
    deliveryFailed: 'Test push delivery failed',
    tokenPreview: 'Token',
    latency: 'Latency',
    removedStale: 'Pruned stale',
  },
  ku: {
    title: 'پشکنینی ئاگادارکردنەوەی ئامێرەکەم',
    subtitle: 'باری مۆڵەت، Service Worker، تۆکنی FCM بپشکنە و ئاگاداری تاقیکردنەوە بنێرە بۆ ئامێرەکەت.',
    permission: 'مۆڵەت',
    serviceWorker: 'Service Worker',
    webPushSubs: 'ئامێرە تۆمارکراوەکان',
    fcmToken: 'تۆکنی FCM',
    vapidSource: 'کلیلی VAPID',
    enablePush: 'چالاککردنی ئاگاداری',
    refresh: 'نوێکردنەوەی تۆکن و بارودۆخ',
    testBtn: 'ناردنی ئاگاداری تاقیکردنەوە بۆ ئامێرەکەم',
    sending: 'دەنێردرێت…',
    logTitle: 'دوایین تۆماری پشکنین',
    active: 'چالاکە',
    missing: 'نییە',
    registered: 'تۆمارکراوە',
    notRegistered: 'تۆمار نەکراوە',
    noLogYet: 'کلیک لە «ناردنی ئاگاداری تاقیکردنەوە» بکە بۆ پشکنینی گەیاندن و هەڵەکان.',
    deliveryOk: 'ئاگاداری تاقیکردنەوە بە سەرکەوتوویی نێردرا',
    deliveryFailed: 'ناردنی ئاگاداری تاقیکردنەوە سەرکەوتوو نەبوو',
    tokenPreview: 'تۆکن',
    latency: 'خێرایی',
    removedStale: 'سڕدراوەی کۆن',
  },
  ar: {
    title: 'تشخيص إشعارات جهازي',
    subtitle: 'تحقق من الإذن، وService Worker، وحالة رمز FCM، وأرسل إشعارًا تجريبيًا إلى جهازك.',
    permission: 'الإذن',
    serviceWorker: 'Service Worker',
    webPushSubs: 'الأجهزة المسجلة',
    fcmToken: 'رمز FCM',
    vapidSource: 'مفتاح VAPID',
    enablePush: 'تفعيل الإشعارات',
    refresh: 'تحديث الرمز والحالة',
    testBtn: 'إرسال إشعار تجريبي لجهازي',
    sending: 'جارٍ الإرسال…',
    logTitle: 'آخر سجل تشخيصي',
    active: 'نشط',
    missing: 'غير متوفر',
    registered: 'مسجل',
    notRegistered: 'غير مسجل',
    noLogYet: 'اضغط على "إرسال إشعار تجريبي لجهازي" لفحص حالة التسليم والأخطاء.',
    deliveryOk: 'تم إرسال الإشعار التجريبي بنجاح',
    deliveryFailed: 'فشل إرسال الإشعار التجريبي',
    tokenPreview: 'الرمز',
    latency: 'الزمن',
    removedStale: 'تم تنظيف قديم',
  },
} as const;

export const PushDiagnosticsCard: React.FC<PushDiagnosticsCardProps> = ({
  lang,
  supported,
  permission,
  isSubscribed,
  subscriptionCount,
  swState,
  vapidMissing,
  serverVapidSource,
  fcmDiagnostic,
  busy,
  testBusy,
  error,
  lastTestDiagnostic,
  onEnablePush,
  onSendTestPush,
  onRefresh,
}) => {
  const L = LABELS[lang] || LABELS.en;
  const isRtl = lang === 'ku' || lang === 'ar';
  const [refreshing, setRefreshing] = useState(false);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const permTone =
    permission === 'granted'
      ? 'text-[#065F46] bg-[#ECFDF5] border-[#059669]/30'
      : permission === 'denied'
      ? 'text-[#991B1B] bg-[#FEF2F2] border-[#DC2626]/30'
      : 'text-[#92400E] bg-[#FFFBEB] border-[#D97706]/30';

  const fcmTone =
    fcmDiagnostic.state === 'registered'
      ? 'text-[#065F46] bg-[#ECFDF5] border-[#059669]/30'
      : fcmDiagnostic.state === 'error' || fcmDiagnostic.state === 'missing_vapid'
      ? 'text-[#991B1B] bg-[#FEF2F2] border-[#DC2626]/30'
      : 'text-[#57534E] bg-[#FAF8F5] border-[#E6DFD5]';

  return (
    <div
      dir={isRtl ? 'rtl' : 'ltr'}
      className="rounded-2xl border border-[#E6DFD5] bg-white p-4 sm:p-5 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <span className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#6B1118]/10 text-[#6B1118]">
            <Bell className="w-4 h-4" />
          </span>
          <div className="min-w-0">
            <h4 className="text-sm font-bold text-[#1C1917]">{L.title}</h4>
            <p className="text-xs text-[#57534E] mt-0.5">{L.subtitle}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={refreshing || busy}
            onClick={() => void handleRefresh()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3 py-2 text-xs font-semibold text-[#1C1917] hover:border-[#6B1118] disabled:opacity-60 cursor-pointer min-h-[38px]"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>{L.refresh}</span>
          </button>
          {supported && !isSubscribed && !vapidMissing && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onEnablePush()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#6B1118]/30 bg-[#6B1118]/10 px-3 py-2 text-xs font-semibold text-[#6B1118] hover:bg-[#6B1118]/15 disabled:opacity-60 cursor-pointer min-h-[38px]"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>{L.enablePush}</span>
            </button>
          )}
          <button
            type="button"
            disabled={testBusy}
            onClick={() => void onSendTestPush()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#6B1118] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#530D12] disabled:opacity-60 cursor-pointer min-h-[38px]"
          >
            <Send className={`w-3.5 h-3.5 ${testBusy ? 'animate-pulse' : ''}`} />
            <span>{testBusy ? L.sending : L.testBtn}</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
        <div className={`rounded-xl border p-2.5 ${permTone}`}>
          <p className="opacity-80">{L.permission}</p>
          <p className="mt-0.5 font-bold uppercase tracking-wide">{supported ? permission : 'unsupported'}</p>
        </div>
        <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-2.5">
          <p className="text-[#57534E]">{L.serviceWorker}</p>
          <p className="mt-0.5 font-bold text-[#1C1917]">
            {swState === 'active' ? L.active : swState === 'missing' ? L.missing : '—'}
          </p>
        </div>
        <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-2.5">
          <p className="text-[#57534E]">{L.webPushSubs}</p>
          <p className="mt-0.5 font-bold text-[#6B1118] tabular-nums">{subscriptionCount}</p>
        </div>
        <div className={`rounded-xl border p-2.5 ${fcmTone}`}>
          <p className="opacity-80">{L.fcmToken}</p>
          <p className="mt-0.5 font-bold">
            {fcmDiagnostic.state === 'registered' ? L.registered : fcmDiagnostic.state}
          </p>
        </div>
        <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-2.5">
          <p className="text-[#57534E]">{L.vapidSource}</p>
          <p className="mt-0.5 font-bold text-[#1C1917]">
            {vapidMissing ? L.missing : serverVapidSource || fcmDiagnostic.vapidSource}
          </p>
        </div>
      </div>

      {(error || fcmDiagnostic.lastError || fcmDiagnostic.tokenPreview) && (
        <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5 text-xs space-y-1 font-mono" dir="ltr">
          {fcmDiagnostic.tokenPreview && (
            <div className="text-[#1C1917]">
              {L.tokenPreview}: {fcmDiagnostic.tokenPreview} · platform={fcmDiagnostic.platform} · key={fcmDiagnostic.vapidSource}
              {fcmDiagnostic.docId ? ` · doc=${fcmDiagnostic.docId}` : ''}
            </div>
          )}
          {fcmDiagnostic.lastError && (
            <div className="flex items-start gap-1.5 text-[#991B1B]">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>FCM: {fcmDiagnostic.lastError}</span>
            </div>
          )}
          {error && (
            <div className="flex items-start gap-1.5 text-[#991B1B]">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>Push: {error}</span>
            </div>
          )}
        </div>
      )}

      <div className="rounded-xl border border-[#E6DFD5] bg-[#1C1917] text-[#FAF8F5] p-3 text-xs space-y-1.5">
        <div className="flex items-center gap-1.5 text-[#E5B742] font-semibold">
          <Terminal className="w-3.5 h-3.5 shrink-0" />
          <span>{L.logTitle}</span>
        </div>
        {!lastTestDiagnostic ? (
          <p className="text-[#D6D3D1]">{L.noLogYet}</p>
        ) : (
          <div className="space-y-1 font-mono text-[11px] leading-relaxed" dir="ltr">
            <div className="flex items-center gap-1.5">
              {lastTestDiagnostic.ok ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-[#34D399] shrink-0" />
              ) : (
                <AlertTriangle className="w-3.5 h-3.5 text-[#F87171] shrink-0" />
              )}
              <span className={lastTestDiagnostic.ok ? 'text-[#34D399]' : 'text-[#F87171]'}>
                {lastTestDiagnostic.ok ? L.deliveryOk : L.deliveryFailed}
              </span>
              <span className="text-[#A8A29E]">({lastTestDiagnostic.checkedAtIso})</span>
            </div>
            <div className="text-[#E7E5E4]">
              permission={lastTestDiagnostic.permission} | fcm={lastTestDiagnostic.fcmState} | sent=
              {lastTestDiagnostic.sent}/{lastTestDiagnostic.targetCount} | failed=
              {lastTestDiagnostic.failed} | {L.removedStale}={lastTestDiagnostic.removed}
              {typeof lastTestDiagnostic.dispatchLatencyMs === 'number'
                ? ` | ${L.latency}=${lastTestDiagnostic.dispatchLatencyMs}ms`
                : ''}
            </div>
            {!lastTestDiagnostic.ok && lastTestDiagnostic.message && (
              <div className="text-[#FCA5A5] break-words">error: {lastTestDiagnostic.message}</div>
            )}
            {lastTestDiagnostic.errors.length > 0 && (
              <div className="space-y-0.5 text-[#FCA5A5]">
                {lastTestDiagnostic.errors.map((err, idx) => (
                  <div key={`${err.host}-${idx}`} className="break-words">
                    • {err.host} [status={err.statusCode ?? 'err'}
                    {err.unregistered ? ', pruned' : ''}]: {err.message}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
