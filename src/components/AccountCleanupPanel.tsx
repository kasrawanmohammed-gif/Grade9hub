import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  Info,
  Lock,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import type { AppLanguage } from '../i18n/translations';
import { apiFetch } from '../lib/api';
import {
  CLOUD_FIREBASE_AUTH_DELETION_NOTE,
  purgeCloudAccountsAndOrphansAsAdmin,
  runCloudAccountCleanupAudit,
} from '../lib/cloudAccounts';
import { purgeDeletedAccountsFromLocalCache } from '../lib/dataSync';
import { useModalScrollLock } from '../lib/modalScrollLock';
import type {
  AccountCleanupAuditItem,
  AccountCleanupAuditReport,
  AccountCleanupCategory,
  AccountCleanupOrphanCollection,
  AccountCleanupOrphanRef,
  AccountCleanupPurgeResult,
} from '../types';
import { formatRelativeLastActive, formatUtcDateTime } from '../utils/dateFormat';

interface AccountCleanupPanelProps {
  lang: AppLanguage;
  currentUserId: number;
  onPurgeComplete: () => Promise<void> | void;
}

type CleanupFilter = 'all' | AccountCleanupCategory | 'orphans';

function getCopy(lang: AppLanguage) {
  if (lang === 'ku') {
    return {
      title: 'پاککردنەوەی سەلامەتی هەژمارەکان',
      subtitle:
        'سەرەتا پشکنینی وشک (Dry-Run) ئەنجام بدە بۆ بینینی هەژمارە چالاک، دووبارە/بێخاوەن و ناچالاکەکان پێش هەر سڕینەوەیەک.',
      thresholdLabel: 'سنووری ناچالاکی:',
      daysOption: (d: number) => `${d} ڕۆژ`,
      runAudit: 'پشکنینی وشک (Dry-Run)',
      auditing: 'دەپشکنێت...',
      emptyHint:
        'هیچ داتایەک ناسڕدرێتەوە تا پشکنین نەکەیت، هەژمارەکان هەڵنەبژێریت و بە نووسینی PURGE دڵنیای نەکەیتەوە.',
      kpiProtected: 'چالاک / پارێزراو',
      kpiDuplicate: 'دووبارە / تاقیکردنەوە',
      kpiInactive: 'ناچالاک',
      kpiOrphans: 'بەڵگەنامە بێخاوەنەکان',
      filterAll: 'هەموو',
      filterProtected: 'پارێزراو',
      filterDuplicate: 'دووبارە/تاقیکردنەوە',
      filterInactive: 'ناچالاک',
      filterOrphans: 'بێخاوەنەکان',
      selectEligible: 'هەڵبژاردنی گونجاوەکان',
      clearSelection: 'پاککردنەوەی هەڵبژاردن',
      purgeSelected: (n: number) => `سڕینەوەی هەڵبژێردراوەکان (${n})`,
      backupNote:
        'پێش سڕینەوە لە SQLite، کۆپییەکی یەدەگ (backup) خۆکارانە لە data/backups/ پاشەکەوت دەکرێت.',
      authNoteTitle: 'تێبینی گرنگ دەربارەی Firebase Auth',
      noMatches: 'هیچ تۆمارێک لەم بەشەدا نییە.',
      colAccount: 'هەژمار',
      colSource: 'سەرچاوە',
      colStatus: 'پۆلێن',
      colActivity: 'دوایین چالاکی',
      colReasons: 'هۆکارەکان',
      protectedLocked: 'پارێزراو',
      orphanHeader: 'بەڵگەنامەی بێخاوەنی Firestore',
      modalTitle: 'دڵنیاکردنەوەی سڕینەوەی هەمیشەیی',
      modalDesc: (acctCount: number, orphanCount: number) =>
        `تۆ خەریکیت ${acctCount} هەژمار و ${orphanCount} بەڵگەنامەی بێخاوەن بۆ هەمیشە دەسڕیتەوە. تکایە PURGE بنووسە بۆ بەردەوامبوون.`,
      typePurgeLabel: 'بۆ دڵنیاکردنەوە وشەی PURGE بنووسە:',
      cancel: 'پاشگەزبوونەوە',
      confirmPurge: 'دڵنیاکردنەوە و سڕینەوە',
      purging: 'دەسڕدرێتەوە...',
      resultTitle: 'ئەنجامی پاککردنەوە',
      resultBackup: 'فایلی یەدەگ:',
      never: 'هیچ چالاکییەک نییە',
      googleTitle: 'هاوتاکردن تەنها لەگەڵ هەژمارە ماوەکانی Google',
      googleDesc:
        'لیستی UID یان ئیمەیڵی هەژمارە ماوەکانی Google دابنێ (یان فایلی JSON/CSV ـی Firebase Auth باربکە) بۆ دۆزینەوەی هەموو تۆمارە سڕاوەکان و نا-Googleـەکان.',
      googlePlaceholder:
        'هەر UID یان ئیمەیڵێک لە دێڕێکدا یان بە کۆما جیاکراوە...',
      uploadExport: 'بارکردنی JSON / CSV',
      clearAllowlist: 'پاککردنەوەی لیست',
      parsedSummary: (uids: number, emails: number, skipped: number) =>
        `${uids} Google UID · ${emails} ئیمەیڵ${skipped > 0 ? ` · ${skipped} نا-Google پشتگوێ خرا` : ''}`,
      allowlistActiveBadge: (uids: number, emails: number) =>
        `هاوتاکردنی Google چالاکە (${uids} UID / ${emails} ئیمەیڵ)`,
      exportReport: 'داگرتنی ڕاپۆرت (JSON)',
      parseError: 'فایلەکە بە شێوەی JSON یان CSV نەخوێندرایەوە.',
      importSuccess: (uids: number, emails: number, skipped: number) =>
        `${uids} UID و ${emails} ئیمەیڵی Google بارکران${skipped > 0 ? ` (${skipped} هەژماری نا-Google جیاکرانەوە)` : ''}.`,
    };
  }
  if (lang === 'ar') {
    return {
      title: 'تنظيف الحسابات الآمن',
      subtitle:
        'شغّل فحصاً تجريبياً (Dry-Run) أولاً لمراجعة الحسابات النشطة والمكررة واليتيمة والخاملة قبل أي حذف.',
      thresholdLabel: 'حد عدم النشاط:',
      daysOption: (d: number) => `${d} يوماً`,
      runAudit: 'تشغيل الفحص التجريبي',
      auditing: 'جاري الفحص...',
      emptyHint:
        'لن يتم حذف أي بيانات حتى تجري الفحص، وتحدد العناصر المؤهلة، وتؤكد بكتابة PURGE.',
      kpiProtected: 'نشط / محمي',
      kpiDuplicate: 'مكرر / اختبار',
      kpiInactive: 'غير نشط',
      kpiOrphans: 'مستندات يتيمة',
      filterAll: 'الكل',
      filterProtected: 'محمي',
      filterDuplicate: 'مكرر/اختبار',
      filterInactive: 'غير نشط',
      filterOrphans: 'يتيمة',
      selectEligible: 'تحديد المؤهلين',
      clearSelection: 'مسح التحديد',
      purgeSelected: (n: number) => `حذف المحدد (${n})`,
      backupNote:
        'قبل الحذف من SQLite، يتم حفظ نسخة احتياطية تلقائياً داخل data/backups/.',
      authNoteTitle: 'ملاحظة هامة حول Firebase Auth',
      noMatches: 'لا توجد سجلات في هذا التصنيف.',
      colAccount: 'الحساب',
      colSource: 'المصدر',
      colStatus: 'التصنيف',
      colActivity: 'آخر نشاط',
      colReasons: 'الأسباب',
      protectedLocked: 'محمي',
      orphanHeader: 'مستند Firestore يتيم',
      modalTitle: 'تأكيد الحذف النهائي للحسابات',
      modalDesc: (acctCount: number, orphanCount: number) =>
        `أنت على وشك حذف ${acctCount} حساباً و ${orphanCount} مستنداً يتيماً نهائياً. اكتب PURGE للمتابعة.`,
      typePurgeLabel: 'اكتب PURGE للتأكيد:',
      cancel: 'إلغاء',
      confirmPurge: 'تأكيد وحذف المحدد',
      purging: 'جاري الحذف...',
      resultTitle: 'نتيجة التنظيف',
      resultBackup: 'النسخة الاحتياطية:',
      never: 'لا يوجد نشاط',
      googleTitle: 'المطابقة مع حسابات Google المتبقية فقط',
      googleDesc:
        'الصق معرّفات UID أو رسائل البريد الإلكتروني لحسابات Google المتبقية (أو ارفع ملف JSON/CSV من Firebase Auth) لاكتشاف جميع السجلات المحذوفة أو غير المرتبطة بـ Google.',
      googlePlaceholder: 'كل UID أو بريد إلكتروني في سطر أو مفصول بفاصلة...',
      uploadExport: 'رفع JSON / CSV',
      clearAllowlist: 'مسح القائمة',
      parsedSummary: (uids: number, emails: number, skipped: number) =>
        `${uids} Google UID · ${emails} بريد${skipped > 0 ? ` · تم استبعاد ${skipped} غير Google` : ''}`,
      allowlistActiveBadge: (uids: number, emails: number) =>
        `مطابقة Google نشطة (${uids} UID / ${emails} بريد)`,
      exportReport: 'تنزيل التقرير (JSON)',
      parseError: 'تعذّر قراءة الملف. استخدم تصدير Firebase Auth JSON أو CSV أو نص عادي.',
      importSuccess: (uids: number, emails: number, skipped: number) =>
        `تم استيراد ${uids} UID و ${emails} بريد Google${skipped > 0 ? ` (تم استبعاد ${skipped} حساب غير Google)` : ''}.`,
    };
  }
  return {
    title: 'Safe Account Cleanup',
    subtitle:
      'Run a read-only dry-run audit first to review protected, duplicate/test, inactive, and orphaned records before deleting anything.',
    thresholdLabel: 'Inactive threshold:',
    daysOption: (d: number) => `${d} days`,
    runAudit: 'Run Dry-Run Audit',
    auditing: 'Scanning...',
    emptyHint:
      'Nothing is deleted until you run the audit, select eligible items, and explicitly confirm by typing PURGE.',
    kpiProtected: 'Active / Protected',
    kpiDuplicate: 'Duplicate / Test',
    kpiInactive: 'Inactive',
    kpiOrphans: 'Orphaned Cloud Docs',
    filterAll: 'All',
    filterProtected: 'Protected',
    filterDuplicate: 'Duplicate / Test',
    filterInactive: 'Inactive',
    filterOrphans: 'Orphan Docs',
    selectEligible: 'Select Eligible',
    clearSelection: 'Clear Selection',
    purgeSelected: (n: number) => `Purge Selected (${n})`,
    backupNote:
      'A timestamped backup snapshot is automatically saved to data/backups/ before any SQLite account is purged.',
    authNoteTitle: 'Important Firebase Auth Note',
    noMatches: 'No records match this filter.',
    colAccount: 'Account',
    colSource: 'Source',
    colStatus: 'Category',
    colActivity: 'Last Active',
    colReasons: 'Reasons',
    protectedLocked: 'Protected',
    orphanHeader: 'Orphaned Firestore Doc',
    modalTitle: 'Confirm Permanent Purge',
    modalDesc: (acctCount: number, orphanCount: number) =>
      `You are about to permanently remove ${acctCount} account(s) and ${orphanCount} orphaned cloud document(s). Type PURGE below to confirm.`,
    typePurgeLabel: 'Type PURGE to confirm:',
    cancel: 'Cancel',
    confirmPurge: 'Confirm & Purge Selected',
    purging: 'Purging...',
    resultTitle: 'Cleanup Completed',
    resultBackup: 'Backup saved:',
    never: 'No activity',
    googleTitle: 'Reconcile Against Remaining Google Accounts',
    googleDesc:
      'Paste remaining Google UIDs and/or emails (or upload a Firebase Auth export JSON/CSV) to flag every deleted or non-Google record across Firestore and SQLite before purging.',
    googlePlaceholder: 'One Google UID or email per line (or comma-separated)...',
    uploadExport: 'Upload JSON / CSV',
    clearAllowlist: 'Clear List',
    parsedSummary: (uids: number, emails: number, skipped: number) =>
      `${uids} Google UID(s) · ${emails} email(s)${skipped > 0 ? ` · ${skipped} non-Google excluded` : ''}`,
    allowlistActiveBadge: (uids: number, emails: number) =>
      `Google Allowlist Active (${uids} UID / ${emails} email)`,
    exportReport: 'Export Report (JSON)',
    parseError: 'Could not parse file. Use a Firebase Auth JSON export, CSV, or plain UID/email list.',
    importSuccess: (uids: number, emails: number, skipped: number) =>
      `Loaded ${uids} Google UID(s) and ${emails} email(s)${skipped > 0 ? ` (${skipped} non-Google skipped)` : ''}.`,
  };
}

interface ParsedGoogleAllowlist {
  uids: string[];
  emails: string[];
  skippedNonGoogle: number;
}

function parseRawAllowlistText(raw: string): ParsedGoogleAllowlist {
  const uidSet = new Set<string>();
  const emailSet = new Set<string>();
  const tokens = raw
    .split(/[\s,;]+/)
    .map((t) => t.replace(/^["']|["']$/g, '').trim())
    .filter(Boolean);
  for (const tok of tokens) {
    if (tok.includes('@') && tok.includes('.')) {
      emailSet.add(tok.toLowerCase());
    } else if (/^[A-Za-z0-9_-]{8,128}$/.test(tok)) {
      uidSet.add(tok);
    }
  }
  return {
    uids: Array.from(uidSet).slice(0, 2000),
    emails: Array.from(emailSet).slice(0, 2000),
    skippedNonGoogle: 0,
  };
}

function parseUploadedAuthExport(content: string): ParsedGoogleAllowlist {
  const trimmed = content.trim();
  if (!trimmed) return { uids: [], emails: [], skippedNonGoogle: 0 };

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed: unknown = JSON.parse(trimmed);
    const records: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { users?: unknown[] }).users)
      ? (parsed as { users: unknown[] }).users
      : [];
    if (records.length > 0) {
      const uidSet = new Set<string>();
      const emailSet = new Set<string>();
      let skippedNonGoogle = 0;

      for (const entry of records) {
        if (typeof entry === 'string') {
          const single = parseRawAllowlistText(entry);
          single.uids.forEach((u) => uidSet.add(u));
          single.emails.forEach((e) => emailSet.add(e));
          continue;
        }
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as {
          localId?: unknown;
          uid?: unknown;
          email?: unknown;
          disabled?: unknown;
          providerUserInfo?: Array<{ providerId?: unknown }>;
        };
        if (rec.disabled === true) {
          skippedNonGoogle += 1;
          continue;
        }
        if (Array.isArray(rec.providerUserInfo)) {
          const hasGoogle = rec.providerUserInfo.some((p) => p?.providerId === 'google.com');
          if (!hasGoogle) {
            skippedNonGoogle += 1;
            continue;
          }
        }
        const uid = String(rec.localId ?? rec.uid ?? '').trim();
        const email = String(rec.email ?? '').trim().toLowerCase();
        if (uid && /^[A-Za-z0-9_-]{8,128}$/.test(uid)) uidSet.add(uid);
        if (email && email.includes('@')) emailSet.add(email);
      }

      return {
        uids: Array.from(uidSet).slice(0, 2000),
        emails: Array.from(emailSet).slice(0, 2000),
        skippedNonGoogle,
      };
    }
  }

  return parseRawAllowlistText(trimmed);
}

function mergeAuditReports(
  sqliteReport: AccountCleanupAuditReport | null,
  cloudReport: AccountCleanupAuditReport | null,
  inactiveDays: number
): AccountCleanupAuditReport {
  const byEmail = new Map<string, AccountCleanupAuditItem>();
  const noEmailItems: AccountCleanupAuditItem[] = [];

  const categoryPriority: Record<AccountCleanupCategory, number> = {
    protected: 3,
    duplicate_or_orphaned: 2,
    inactive: 1,
  };

  const ingest = (item: AccountCleanupAuditItem) => {
    const email = String(item.email || '').trim().toLowerCase();
    if (!email) {
      noEmailItems.push(item);
      return;
    }
    const existing = byEmail.get(email);
    if (!existing) {
      byEmail.set(email, { ...item });
      return;
    }

    // If either store considers this account protected, keep it protected!
    const nextCategory =
      categoryPriority[item.category] > categoryPriority[existing.category]
        ? item.category
        : existing.category;

    const mergedReasons = Array.from(
      new Set([
        ...(nextCategory === 'protected'
          ? [...existing.reasons, ...item.reasons].filter(
              (r) => !/no activity for|duplicate email/i.test(r)
            )
          : [...existing.reasons, ...item.reasons]),
      ])
    );

    const nextDays =
      existing.daysInactive !== null && item.daysInactive !== null
        ? Math.min(existing.daysInactive, item.daysInactive)
        : existing.daysInactive ?? item.daysInactive;

    const nextLastActive =
      (Date.parse(item.lastActiveAt || '') || 0) > (Date.parse(existing.lastActiveAt || '') || 0)
        ? item.lastActiveAt
        : existing.lastActiveAt;

    byEmail.set(email, {
      ...existing,
      key: `both:${email}`,
      source: existing.source === item.source ? existing.source : 'both',
      id: existing.id ?? item.id,
      uid: existing.uid ?? item.uid,
      name: existing.name !== 'Grade 9 Student' ? existing.name : item.name,
      role: existing.role === 'teacher' || item.role === 'teacher' ? 'teacher' : 'student',
      isAdmin: existing.isAdmin || item.isAdmin,
      category: nextCategory,
      reasons: mergedReasons.length > 0 ? mergedReasons : existing.reasons,
      lastActiveAt: nextLastActive,
      daysInactive: nextDays,
      totalPoints: Math.max(existing.totalPoints, item.totalPoints),
      quizzesCompleted: Math.max(existing.quizzesCompleted, item.quizzesCompleted),
      messagesCount: Math.max(existing.messagesCount, item.messagesCount),
      collections: Array.from(new Set([...existing.collections, ...item.collections])),
      isDuplicate: existing.isDuplicate || item.isDuplicate,
      isTestAccount: existing.isTestAccount || item.isTestAccount,
      isOrphaned: existing.isOrphaned || item.isOrphaned,
      notInGoogleAllowlist: existing.notInGoogleAllowlist || item.notInGoogleAllowlist,
      authProvider: existing.authProvider || item.authProvider,
    });
  };

  for (const item of sqliteReport?.items || []) ingest(item);
  for (const item of cloudReport?.items || []) ingest(item);

  const items = [...byEmail.values(), ...noEmailItems].sort((a, b) => {
    const order: Record<AccountCleanupCategory, number> = {
      duplicate_or_orphaned: 0,
      inactive: 1,
      protected: 2,
    };
    if (order[a.category] !== order[b.category]) return order[a.category] - order[b.category];
    return (b.daysInactive ?? 0) - (a.daysInactive ?? 0);
  });

  const orphanRefs = cloudReport?.orphanRefs || [];
  const orphanCounts: Record<AccountCleanupOrphanCollection, number> = cloudReport?.summary
    .orphanDocsByCollection || {
    leaderboard_entries: 0,
    peer_presence: 0,
    fcm_tokens: 0,
    school_accounts: 0,
  };

  return {
    generatedAt: new Date().toISOString(),
    inactiveDaysThreshold: inactiveDays,
    summary: {
      totalScanned: items.length,
      protectedCount: items.filter((i) => i.category === 'protected').length,
      duplicateOrOrphanedCount: items.filter((i) => i.category === 'duplicate_or_orphaned').length,
      inactiveCount: items.filter((i) => i.category === 'inactive').length,
      sqliteTotal: sqliteReport?.summary.sqliteTotal || 0,
      firestoreTotal: cloudReport?.summary.firestoreTotal || 0,
      orphanDocsByCollection: orphanCounts,
      totalOrphanDocs: orphanRefs.length,
    },
    items,
    orphanRefs,
    backupAvailable: Boolean(sqliteReport?.backupAvailable),
    firebaseAuthNote:
      sqliteReport?.firebaseAuthNote ||
      cloudReport?.firebaseAuthNote ||
      CLOUD_FIREBASE_AUTH_DELETION_NOTE,
    googleReconcileActive: Boolean(
      sqliteReport?.googleReconcileActive || cloudReport?.googleReconcileActive
    ),
    allowedGoogleUidsCount: Math.max(
      sqliteReport?.allowedGoogleUidsCount || 0,
      cloudReport?.allowedGoogleUidsCount || 0
    ),
    allowedGoogleEmailsCount: Math.max(
      sqliteReport?.allowedGoogleEmailsCount || 0,
      cloudReport?.allowedGoogleEmailsCount || 0
    ),
  };
}

export const AccountCleanupPanel: React.FC<AccountCleanupPanelProps> = ({
  lang,
  currentUserId,
  onPurgeComplete,
}) => {
  const copy = getCopy(lang);
  const [inactiveDays, setInactiveDays] = useState<30 | 60 | 90>(60);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [report, setReport] = useState<AccountCleanupAuditReport | null>(null);
  const [filter, setFilter] = useState<CleanupFilter>('all');
  const [selectedItemKeys, setSelectedItemKeys] = useState<Set<string>>(new Set());
  const [selectedOrphanKeys, setSelectedOrphanKeys] = useState<Set<string>>(new Set());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmationText, setConfirmationText] = useState('');
  const [purging, setPurging] = useState(false);
  const [purgeResult, setPurgeResult] = useState<AccountCleanupPurgeResult | null>(null);
  const [purgeError, setPurgeError] = useState<string | null>(null);
  const [allowlistText, setAllowlistText] = useState('');
  const [skippedNonGoogleCount, setSkippedNonGoogleCount] = useState(0);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const parsedAllowlist = useMemo(() => {
    const parsed = parseRawAllowlistText(allowlistText);
    return { ...parsed, skippedNonGoogle: skippedNonGoogleCount };
  }, [allowlistText, skippedNonGoogleCount]);

  useModalScrollLock(confirmOpen);

  useEffect(() => {
    if (!confirmOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !purging) {
        setConfirmOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmOpen, purging]);

  const orphanKey = (ref: AccountCleanupOrphanRef) => `${ref.collection}:${ref.docId}`;

  const handleUploadAllowlist = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const content = await file.text();
      const parsed = parseUploadedAuthExport(content);
      const mergedLines = [...parsed.uids, ...parsed.emails];
      setAllowlistText(mergedLines.join('\n'));
      setSkippedNonGoogleCount(parsed.skippedNonGoogle);
      setImportNotice(
        copy.importSuccess(parsed.uids.length, parsed.emails.length, parsed.skippedNonGoogle)
      );
      setScanError(null);
    } catch {
      setImportNotice(null);
      setScanError(copy.parseError);
    }
  };

  const handleDownloadAuditReport = () => {
    if (!report) return;
    const dateSlug = new Date().toISOString().slice(0, 10);
    const payload = {
      ...report,
      exportedAt: new Date().toISOString(),
      allowlistPreview: {
        googleUidCount: parsedAllowlist.uids.length,
        googleEmailCount: parsedAllowlist.emails.length,
        skippedNonGoogleCount: parsedAllowlist.skippedNonGoogle,
      },
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `grade9hub-reconcile-audit-${dateSlug}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleRunAudit = async () => {
    setScanning(true);
    setScanError(null);
    setPurgeError(null);
    setPurgeResult(null);
    setSelectedItemKeys(new Set());
    setSelectedOrphanKeys(new Set());

    const allowedGoogleUids = parsedAllowlist.uids;
    const allowedGoogleEmails = parsedAllowlist.emails;

    try {
      const [sqliteRes, cloudRes] = await Promise.all([
        apiFetch<AccountCleanupAuditReport>('/api/admin/cleanup/audit', {
          method: 'POST',
          body: JSON.stringify({
            inactiveDays,
            allowedGoogleUids,
            allowedGoogleEmails,
          }),
        }).catch((err) => {
          console.warn('SQLite cleanup audit skipped:', err);
          return null;
        }),
        runCloudAccountCleanupAudit({
          inactiveDays,
          allowedGoogleUids,
          allowedGoogleEmails,
        }).catch((err) => {
          console.warn('Firestore cleanup audit skipped:', err);
          return null;
        }),
      ]);

      if (!sqliteRes && !cloudRes) {
        throw new Error('Could not read account records from either the server or Firestore.');
      }

      const merged = mergeAuditReports(sqliteRes, cloudRes, inactiveDays);
      setReport(merged);
      setFilter(
        merged.summary.duplicateOrOrphanedCount > 0
          ? 'duplicate_or_orphaned'
          : merged.summary.inactiveCount > 0
          ? 'inactive'
          : merged.summary.totalOrphanDocs > 0
          ? 'orphans'
          : 'all'
      );
    } catch (err) {
      setScanError(err instanceof Error ? err.message : 'Failed to run account cleanup audit.');
    } finally {
      setScanning(false);
    }
  };

  const eligibleItems = useMemo(
    () => (report?.items || []).filter((i) => i.category !== 'protected'),
    [report]
  );

  const visibleItems = useMemo(() => {
    if (!report) return [];
    if (filter === 'orphans') return [];
    if (filter === 'all') return report.items;
    return report.items.filter((i) => i.category === filter);
  }, [report, filter]);

  const visibleOrphans = useMemo(() => {
    if (!report) return [];
    if (filter === 'orphans' || filter === 'all') return report.orphanRefs;
    return [];
  }, [report, filter]);

  const toggleItem = (key: string) => {
    setSelectedItemKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleOrphan = (key: string) => {
    setSelectedOrphanKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleSelectAllEligible = () => {
    setSelectedItemKeys(new Set(eligibleItems.map((i) => i.key)));
    setSelectedOrphanKeys(new Set((report?.orphanRefs || []).map(orphanKey)));
  };

  const handleClearSelection = () => {
    setSelectedItemKeys(new Set());
    setSelectedOrphanKeys(new Set());
  };

  const totalSelected = selectedItemKeys.size + selectedOrphanKeys.size;

  const handleConfirmPurge = async () => {
    if (!report || purging) return;
    if (confirmationText.trim().toUpperCase() !== 'PURGE') return;

    setPurging(true);
    setPurgeError(null);

    try {
      const selectedAccounts = report.items.filter(
        (i) => selectedItemKeys.has(i.key) && i.category !== 'protected'
      );
      const selectedOrphans = report.orphanRefs.filter((r) =>
        selectedOrphanKeys.has(orphanKey(r))
      );

      const sqliteIds = selectedAccounts
        .map((i) => i.id)
        .filter((id): id is number => typeof id === 'number' && id > 0);

      let sqliteRes: AccountCleanupPurgeResult | null = null;
      if (sqliteIds.length > 0) {
        sqliteRes = await apiFetch<AccountCleanupPurgeResult>('/api/admin/cleanup/purge', {
          method: 'POST',
          body: JSON.stringify({
            userIds: sqliteIds,
            confirmationText: 'PURGE',
            inactiveDays,
          }),
        });
      }

      const cloudAccounts = selectedAccounts.filter(
        (i) => Boolean(i.uid) || (i.source !== 'sqlite' && Boolean(i.email))
      );
      const cloudRes =
        cloudAccounts.length > 0 || selectedOrphans.length > 0
          ? await purgeCloudAccountsAndOrphansAsAdmin({
              accounts: cloudAccounts.map((a) => ({
                email: a.email,
                uid: a.uid,
                role: a.role,
                isAdmin: a.isAdmin,
              })),
              orphanRefs: selectedOrphans,
            })
          : {
              deletedCloudUids: [],
              deletedEmails: [],
              deletedOrphanDocs: 0,
              skipped: [],
              errors: [],
            };

      const deletedSqliteIds = sqliteRes?.deletedSqliteIds || [];
      const deletedCloudUids = Array.from(
        new Set([...(sqliteRes?.deletedCloudUids || []), ...cloudRes.deletedCloudUids])
      );
      const deletedEmails = Array.from(
        new Set([...(sqliteRes?.deletedEmails || []), ...cloudRes.deletedEmails])
      );

      await purgeDeletedAccountsFromLocalCache({
        viewerUserId: currentUserId,
        userIds: deletedSqliteIds,
        emails: deletedEmails,
        uids: deletedCloudUids,
      });

      const combinedResult: AccountCleanupPurgeResult = {
        ok: (sqliteRes ? sqliteRes.ok : true) && cloudRes.errors.length === 0,
        backupDbFile: sqliteRes?.backupDbFile ?? null,
        backupJsonFile: sqliteRes?.backupJsonFile ?? null,
        deletedSqliteIds,
        deletedCloudUids,
        deletedEmails,
        deletedOrphanDocs: cloudRes.deletedOrphanDocs,
        skipped: [...(sqliteRes?.skipped || []), ...cloudRes.skipped],
        errors: [...(sqliteRes?.errors || []), ...cloudRes.errors],
        firebaseAuthNote: report.firebaseAuthNote,
      };

      setPurgeResult(combinedResult);
      setConfirmOpen(false);
      setConfirmationText('');
      setSelectedItemKeys(new Set());
      setSelectedOrphanKeys(new Set());

      await onPurgeComplete();
      // Re-run audit so the admin immediately sees the clean state
      await handleRunAudit();
      setPurgeResult(combinedResult);
    } catch (err) {
      setPurgeError(err instanceof Error ? err.message : 'Account purge failed.');
    } finally {
      setPurging(false);
    }
  };

  return (
    <div className="rounded-2xl border border-[#E6DFD5] bg-white p-4 sm:p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-[#6B1118]/10 text-[#6B1118] flex items-center justify-center shrink-0">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h4 className="text-sm sm:text-base font-bold text-[#1C1917]">{copy.title}</h4>
            <p className="text-xs text-[#57534E] mt-0.5">{copy.subtitle}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#57534E]">
            <span>{copy.thresholdLabel}</span>
            <select
              value={inactiveDays}
              onChange={(e) => setInactiveDays(Number(e.target.value) as 30 | 60 | 90)}
              disabled={scanning || purging}
              className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-2.5 py-1.5 text-xs font-semibold text-[#1C1917] focus:outline-none focus:border-[#6B1118]"
            >
              <option value={30}>{copy.daysOption(30)}</option>
              <option value={60}>{copy.daysOption(60)}</option>
              <option value={90}>{copy.daysOption(90)}</option>
            </select>
          </label>
          <button
            type="button"
            disabled={scanning || purging}
            onClick={() => void handleRunAudit()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#6B1118] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#530D12] disabled:opacity-50 cursor-pointer min-h-[36px]"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
            <span>{scanning ? copy.auditing : copy.runAudit}</span>
          </button>
        </div>
      </div>

      {/* Important safeguards & Firebase Auth notice */}
      <div className="rounded-xl border border-[#E5B742]/45 bg-[#FEF9E7] px-3.5 py-2.5 text-xs text-[#5C450B] space-y-1">
        <div className="flex items-start gap-2">
          <Info className="w-4 h-4 shrink-0 mt-0.5 text-[#B4820E]" />
          <div className="space-y-1">
            <p className="font-semibold">{copy.authNoteTitle}</p>
            <p>{CLOUD_FIREBASE_AUTH_DELETION_NOTE}</p>
            <p className="text-[#5C450B]/90">{copy.backupNote}</p>
          </div>
        </div>
      </div>

      {/* Google-Only Allowlist Reconciliation */}
      <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-bold text-[#1C1917]">{copy.googleTitle}</p>
            <p className="text-[11px] text-[#57534E] mt-0.5">{copy.googleDesc}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.csv,.txt,application/json,text/csv,text/plain"
              className="hidden"
              onChange={(e) => void handleUploadAllowlist(e)}
            />
            <button
              type="button"
              disabled={scanning || purging}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E6DFD5] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#6B1118] hover:border-[#6B1118] disabled:opacity-50 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{copy.uploadExport}</span>
            </button>
            {allowlistText.trim().length > 0 && (
              <button
                type="button"
                disabled={scanning || purging}
                onClick={() => {
                  setAllowlistText('');
                  setSkippedNonGoogleCount(0);
                  setImportNotice(null);
                }}
                className="rounded-lg border border-[#E6DFD5] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#57534E] hover:border-[#6B1118] disabled:opacity-50 cursor-pointer"
              >
                {copy.clearAllowlist}
              </button>
            )}
          </div>
        </div>
        <textarea
          value={allowlistText}
          onChange={(e) => {
            setAllowlistText(e.target.value);
            setSkippedNonGoogleCount(0);
            setImportNotice(null);
          }}
          rows={3}
          dir="ltr"
          disabled={scanning || purging}
          placeholder={copy.googlePlaceholder}
          className="w-full rounded-xl border border-[#E6DFD5] bg-white px-3 py-2 text-xs font-mono text-[#1C1917] focus:outline-none focus:border-[#6B1118] disabled:opacity-50"
        />
        {(parsedAllowlist.uids.length > 0 || parsedAllowlist.emails.length > 0 || importNotice) && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="font-semibold text-[#065F46]">
              {copy.parsedSummary(
                parsedAllowlist.uids.length,
                parsedAllowlist.emails.length,
                parsedAllowlist.skippedNonGoogle
              )}
            </span>
            {importNotice && <span className="text-[#57534E]">{importNotice}</span>}
          </div>
        )}
      </div>

      {scanError && (
        <div className="rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-medium text-[#991B1B]">
          {scanError}
        </div>
      )}

      {purgeError && (
        <div className="rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-medium text-[#991B1B]">
          {purgeError}
        </div>
      )}

      {purgeResult && (
        <div className="rounded-xl border border-[#059669]/35 bg-[#ECFDF5] p-3.5 text-xs text-[#065F46] space-y-1.5">
          <div className="flex items-center gap-2 font-bold">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{copy.resultTitle}</span>
          </div>
          <p className="tabular-nums">
            SQLite deleted: <strong>{purgeResult.deletedSqliteIds.length}</strong> · Firestore
            deleted: <strong>{purgeResult.deletedEmails.length || purgeResult.deletedCloudUids.length}</strong>{' '}
            · Orphan docs deleted: <strong>{purgeResult.deletedOrphanDocs}</strong>
            {purgeResult.skipped.length > 0 && (
              <>
                {' '}
                · Skipped: <strong>{purgeResult.skipped.length}</strong>
              </>
            )}
          </p>
          {(purgeResult.backupDbFile || purgeResult.backupJsonFile) && (
            <p className="text-[11px] break-all">
              {copy.resultBackup}{' '}
              {[purgeResult.backupDbFile, purgeResult.backupJsonFile].filter(Boolean).join(', ')}
            </p>
          )}
          {purgeResult.errors.length > 0 && (
            <p className="text-[#991B1B] font-medium">
              Errors: {purgeResult.errors.slice(0, 3).join(' | ')}
            </p>
          )}
        </div>
      )}

      {!report && !scanning && (
        <p className="text-xs text-[#57534E] bg-[#FAF8F5] border border-dashed border-[#E6DFD5] rounded-xl px-4 py-5 text-center">
          {copy.emptyHint}
        </p>
      )}

      {report && (
        <div className="space-y-4">
          {/* Summary KPI cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-xl border border-[#059669]/30 bg-[#ECFDF5]/60 p-3">
              <p className="text-[11px] font-semibold text-[#065F46]">{copy.kpiProtected}</p>
              <p className="text-2xl font-bold text-[#065F46] tabular-nums mt-0.5">
                {report.summary.protectedCount}
              </p>
            </div>
            <div className="rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2]/70 p-3">
              <p className="text-[11px] font-semibold text-[#991B1B]">{copy.kpiDuplicate}</p>
              <p className="text-2xl font-bold text-[#991B1B] tabular-nums mt-0.5">
                {report.summary.duplicateOrOrphanedCount}
              </p>
            </div>
            <div className="rounded-xl border border-[#D97706]/30 bg-[#FFFBEB] p-3">
              <p className="text-[11px] font-semibold text-[#92400E]">{copy.kpiInactive}</p>
              <p className="text-2xl font-bold text-[#92400E] tabular-nums mt-0.5">
                {report.summary.inactiveCount}
              </p>
            </div>
            <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-3">
              <p className="text-[11px] font-semibold text-[#57534E]">{copy.kpiOrphans}</p>
              <p className="text-2xl font-bold text-[#6B1118] tabular-nums mt-0.5">
                {report.summary.totalOrphanDocs}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#57534E]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5" />
                SQLite: {report.summary.sqliteTotal} · Firestore: {report.summary.firestoreTotal} ·{' '}
                {formatUtcDateTime(report.generatedAt)}
              </span>
              {report.googleReconcileActive && (
                <span className="inline-flex items-center rounded-md bg-[#ECFDF5] border border-[#059669]/30 px-2 py-0.5 text-[10px] font-bold text-[#065F46]">
                  {copy.allowlistActiveBadge(
                    report.allowedGoogleUidsCount || 0,
                    report.allowedGoogleEmailsCount || 0
                  )}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleDownloadAuditReport}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#E6DFD5] bg-white px-2.5 py-1 text-xs font-semibold text-[#1C1917] hover:border-[#6B1118] cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{copy.exportReport}</span>
              </button>
              <button
                type="button"
                onClick={handleSelectAllEligible}
                disabled={eligibleItems.length === 0 && report.orphanRefs.length === 0}
                className="rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-2.5 py-1 text-xs font-semibold text-[#6B1118] hover:border-[#6B1118] disabled:opacity-40 cursor-pointer"
              >
                {copy.selectEligible}
              </button>
              <button
                type="button"
                onClick={handleClearSelection}
                disabled={totalSelected === 0}
                className="rounded-lg border border-[#E6DFD5] bg-white px-2.5 py-1 text-xs font-semibold text-[#57534E] hover:border-[#6B1118] disabled:opacity-40 cursor-pointer"
              >
                {copy.clearSelection}
              </button>
              <button
                type="button"
                disabled={totalSelected === 0 || purging}
                onClick={() => {
                  setConfirmationText('');
                  setConfirmOpen(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#DC2626] px-3 py-1 text-xs font-semibold text-white hover:bg-[#B91C1C] disabled:opacity-40 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{copy.purgeSelected(totalSelected)}</span>
              </button>
            </div>
          </div>

          {/* Filter Tabs */}
          <div className="flex flex-wrap gap-2">
            {(
              [
                { id: 'all', label: `${copy.filterAll} (${report.summary.totalScanned + report.summary.totalOrphanDocs})` },
                { id: 'duplicate_or_orphaned', label: `${copy.filterDuplicate} (${report.summary.duplicateOrOrphanedCount})` },
                { id: 'inactive', label: `${copy.filterInactive} (${report.summary.inactiveCount})` },
                { id: 'orphans', label: `${copy.filterOrphans} (${report.summary.totalOrphanDocs})` },
                { id: 'protected', label: `${copy.filterProtected} (${report.summary.protectedCount})` },
              ] as Array<{ id: CleanupFilter; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`rounded-xl px-3 py-1.5 text-xs font-semibold border transition cursor-pointer ${
                  filter === tab.id
                    ? 'bg-[#6B1118] text-white border-[#6B1118]'
                    : 'bg-[#FAF8F5] text-[#57534E] border-[#E6DFD5] hover:border-[#6B1118]/40'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Results Table */}
          {visibleItems.length === 0 && visibleOrphans.length === 0 ? (
            <p className="text-xs text-[#57534E] bg-[#FAF8F5] rounded-xl px-4 py-6 text-center">
              {copy.noMatches}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-[#E6DFD5]">
              <table className="w-full text-start text-xs">
                <thead className="bg-[#FAF8F5] border-b border-[#E6DFD5] text-[#57534E]">
                  <tr>
                    <th className="p-2.5 w-9" />
                    <th className="p-2.5 text-start font-semibold">{copy.colAccount}</th>
                    <th className="p-2.5 text-start font-semibold">{copy.colSource}</th>
                    <th className="p-2.5 text-start font-semibold">{copy.colStatus}</th>
                    <th className="p-2.5 text-start font-semibold">{copy.colActivity}</th>
                    <th className="p-2.5 text-start font-semibold">{copy.colReasons}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6DFD5]">
                  {visibleItems.map((item) => {
                    const locked = item.category === 'protected';
                    const checked = selectedItemKeys.has(item.key);
                    const rel = item.lastActiveAt
                      ? formatRelativeLastActive(item.lastActiveAt, lang)
                      : null;
                    return (
                      <tr
                        key={item.key}
                        className={
                          locked ? 'bg-white' : checked ? 'bg-[#FEF2F2]/60' : 'bg-white hover:bg-[#FAF8F5]/70'
                        }
                      >
                        <td className="p-2.5 align-top">
                          {locked ? (
                            <Lock className="w-3.5 h-3.5 text-[#059669] mx-auto" />
                          ) : (
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleItem(item.key)}
                              className="h-4 w-4 accent-[#6B1118] cursor-pointer"
                            />
                          )}
                        </td>
                        <td className="p-2.5 align-top">
                          <div className="flex items-center gap-1.5 font-semibold text-[#1C1917]">
                            <Users className="w-3.5 h-3.5 text-[#6B1118]/70 shrink-0" />
                            <span className="truncate max-w-[180px]">{item.name}</span>
                          </div>
                          <div className="text-[11px] text-[#57534E] break-all mt-0.5">
                            {item.email || item.uid || `#${item.id}`}
                          </div>
                          <div className="text-[10px] text-[#57534E] mt-0.5 tabular-nums">
                            {item.totalPoints} pts · {item.quizzesCompleted} quizzes ·{' '}
                            {item.messagesCount} msgs
                          </div>
                        </td>
                        <td className="p-2.5 align-top">
                          <span className="inline-flex items-center rounded-md border border-[#E6DFD5] bg-[#FAF8F5] px-2 py-0.5 text-[10px] font-semibold uppercase text-[#57534E]">
                            {item.source}
                          </span>
                          <div className="text-[10px] text-[#57534E] mt-1 max-w-[150px] break-words">
                            {item.collections.join(', ')}
                          </div>
                        </td>
                        <td className="p-2.5 align-top">
                          <span
                            className={`inline-flex items-center rounded-md px-2 py-0.5 text-[10px] font-bold ${
                              item.category === 'protected'
                                ? 'bg-[#ECFDF5] text-[#065F46]'
                                : item.category === 'duplicate_or_orphaned'
                                ? 'bg-[#FEF2F2] text-[#991B1B]'
                                : 'bg-[#FFFBEB] text-[#92400E]'
                            }`}
                          >
                            {item.category === 'protected'
                              ? copy.protectedLocked
                              : item.category === 'duplicate_or_orphaned'
                              ? copy.filterDuplicate
                              : copy.filterInactive}
                          </span>
                        </td>
                        <td className="p-2.5 align-top text-[11px] text-[#57534E] whitespace-nowrap">
                          {rel?.text || copy.never}
                        </td>
                        <td className="p-2.5 align-top text-[11px] text-[#57534E]">
                          {item.reasons.join(' · ')}
                        </td>
                      </tr>
                    );
                  })}

                  {visibleOrphans.map((ref) => {
                    const key = orphanKey(ref);
                    const checked = selectedOrphanKeys.has(key);
                    return (
                      <tr
                        key={key}
                        className={checked ? 'bg-[#FEF2F2]/60' : 'bg-[#FAF8F5]/40 hover:bg-[#FAF8F5]'}
                      >
                        <td className="p-2.5 align-top">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleOrphan(key)}
                            className="h-4 w-4 accent-[#6B1118] cursor-pointer"
                          />
                        </td>
                        <td className="p-2.5 align-top">
                          <div className="font-semibold text-[#1C1917] break-all">
                            {ref.collection}/{ref.docId}
                          </div>
                          {(ref.email || ref.uid) && (
                            <div className="text-[11px] text-[#57534E] break-all mt-0.5">
                              {ref.email || ref.uid}
                            </div>
                          )}
                        </td>
                        <td className="p-2.5 align-top">
                          <span className="inline-flex items-center rounded-md border border-[#E6DFD5] bg-white px-2 py-0.5 text-[10px] font-semibold uppercase text-[#57534E]">
                            firestore
                          </span>
                        </td>
                        <td className="p-2.5 align-top">
                          <span className="inline-flex items-center rounded-md bg-[#FEF2F2] text-[#991B1B] px-2 py-0.5 text-[10px] font-bold">
                            {copy.orphanHeader}
                          </span>
                        </td>
                        <td className="p-2.5 align-top text-[11px] text-[#57534E]">—</td>
                        <td className="p-2.5 align-top text-[11px] text-[#57534E]">{ref.reason}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Confirmation Modal */}
      {confirmOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          onClick={() => {
            if (!purging) setConfirmOpen(false);
          }}
        >
          <div
            className="w-full max-w-md rounded-2xl bg-white border border-[#E6DFD5] shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sticky top-0 flex items-center justify-between gap-2 bg-[#6B1118] text-white px-5 py-3.5">
              <div className="flex items-center gap-2 font-bold text-sm">
                <AlertTriangle className="w-4 h-4 text-[#E5B742]" />
                <span>{copy.modalTitle}</span>
              </div>
              <button
                type="button"
                disabled={purging}
                onClick={() => setConfirmOpen(false)}
                aria-label="Close"
                className="w-8 h-8 rounded-lg hover:bg-white/15 flex items-center justify-center cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-sm text-[#1C1917]">
                {copy.modalDesc(selectedItemKeys.size, selectedOrphanKeys.size)}
              </p>
              <div className="rounded-xl border border-[#E5B742]/45 bg-[#FEF9E7] px-3 py-2 text-[11px] text-[#5C450B]">
                {CLOUD_FIREBASE_AUTH_DELETION_NOTE}
              </div>
              <label className="block space-y-1.5">
                <span className="text-xs font-semibold text-[#57534E]">{copy.typePurgeLabel}</span>
                <input
                  type="text"
                  value={confirmationText}
                  onChange={(e) => setConfirmationText(e.target.value)}
                  placeholder="PURGE"
                  disabled={purging}
                  className="w-full rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5 text-sm font-mono font-bold text-[#1C1917] focus:outline-none focus:border-[#6B1118]"
                />
              </label>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={purging}
                  onClick={() => setConfirmOpen(false)}
                  className="rounded-xl border border-[#E6DFD5] bg-white px-4 py-2 text-xs font-semibold text-[#57534E] hover:border-[#6B1118] cursor-pointer disabled:opacity-50"
                >
                  {copy.cancel}
                </button>
                <button
                  type="button"
                  disabled={purging || confirmationText.trim().toUpperCase() !== 'PURGE'}
                  onClick={() => void handleConfirmPurge()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#DC2626] px-4 py-2 text-xs font-semibold text-white hover:bg-[#B91C1C] cursor-pointer disabled:opacity-40"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{purging ? copy.purging : copy.confirmPurge}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
