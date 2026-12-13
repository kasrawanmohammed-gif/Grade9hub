import React, { Component, Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  ClipboardList,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileCheck2,
  FileImage,
  FileText,
  Layers,
  Maximize2,
  Paperclip,
  Save,
  Search,
  Trash2,
  Upload,
  WifiOff,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import {
  STATIC_CHAPTER_QA_ATTACHMENTS,
  formatAttachmentBytes,
  getLocalizedAttachmentText,
} from '../lib/chapterQaAttachments';
import curriculumData from '../lib/curriculumSnapshot.json';
import { getAttachmentDownloadHref } from '../lib/textbookCatalog';
import { useLanguage } from '../contexts/LanguageContext';
import {
  Chapter,
  ChapterQaAttachment,
  ChapterSectionQA,
  ChapterSectionQACategory,
  ChapterSectionQACounts,
  ChapterSectionQAResponse,
  User,
} from '../types';
import type { ImageViewerItem } from './ChapterQaImageViewerModal';
import { ScientificText } from './ScientificText';

const TextbookPdfViewerModal = lazy(() =>
  import('./TextbookPdfViewerModal').then((m) => ({ default: m.TextbookPdfViewerModal }))
);
const ChapterQaImageViewerModal = lazy(() =>
  import('./ChapterQaImageViewerModal').then((m) => ({ default: m.ChapterQaImageViewerModal }))
);

interface PreviewLoadingOverlayProps {
  title: string;
  loadingText: string;
  closeLabel: string;
  onClose: () => void;
}

const PreviewLoadingOverlay: React.FC<PreviewLoadingOverlayProps> = ({
  title,
  loadingText,
  closeLabel,
  onClose,
}) => (
  <div
    className="fixed inset-0 z-50 h-dvh max-h-dvh overflow-hidden flex flex-col bg-[#1C1917]/95 backdrop-blur-sm"
    role="dialog"
    aria-modal="true"
    aria-label={title}
  >
    <header className="flex items-center justify-between gap-2 border-b border-white/10 bg-[#1C1917] px-3 py-2 sm:px-5 text-white shrink-0">
      <div className="flex items-center gap-2.5 min-w-0">
        <button
          type="button"
          onClick={onClose}
          aria-label={closeLabel}
          className="inline-flex items-center justify-center rounded-lg border border-white/15 bg-white/5 p-2 text-white hover:bg-white/15 transition-colors cursor-pointer min-h-[38px] min-w-[38px]"
        >
          <X className="w-4 h-4 sm:w-5 sm:h-5" />
        </button>
        <h3 className="text-sm sm:text-base font-bold truncate text-white">{title}</h3>
      </div>
    </header>
    <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-white">
      <span className="w-7 h-7 rounded-full border-2 border-[#E5B742] border-t-transparent animate-spin" />
      <p className="text-xs sm:text-sm text-white/80 font-medium">{loadingText}</p>
    </div>
  </div>
);

interface PreviewErrorBoundaryProps {
  fallback: React.ReactNode;
  resetKey: string;
  children: React.ReactNode;
}

interface PreviewErrorBoundaryState {
  hasError: boolean;
}

class PreviewErrorBoundary extends Component<
  PreviewErrorBoundaryProps,
  PreviewErrorBoundaryState
> {
  state: PreviewErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): PreviewErrorBoundaryState {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: PreviewErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

interface ChapterSectionQAViewProps {
  user: User;
  chapters: Chapter[];
  initialChapterId?: number | null;
  onClearInitialChapter?: () => void;
  onRefreshChapters?: () => Promise<void>;
}

const CACHE_KEY_PREFIX = 'grade9hub_chapter_section_qa_cache_v2_';

function getSnapshotFallbackChapters(lang: 'en' | 'ku' | 'ar'): Chapter[] {
  const raw = Array.isArray(curriculumData?.chapters) ? curriculumData.chapters : [];
  return raw
    .map((c) => {
      const ch = c as {
        chapter_number: number;
        title: string;
        description?: string;
        title_ku?: string;
        description_ku?: string;
        title_ar?: string;
        description_ar?: string;
        updated_at?: string;
      };
      const title =
        lang === 'ku'
          ? (ch.title_ku || '').trim() || ch.title
          : lang === 'ar'
          ? (ch.title_ar || '').trim() || ch.title
          : ch.title;
      const description =
        lang === 'ku'
          ? (ch.description_ku || '').trim() || ch.description || ''
          : lang === 'ar'
          ? (ch.description_ar || '').trim() || ch.description || ''
          : ch.description || '';
      return {
        chapter_number: ch.chapter_number,
        title,
        description,
        question_count: 0,
        updated_at: ch.updated_at || '',
      };
    })
    .sort((a, b) => a.chapter_number - b.chapter_number);
}

export const ChapterSectionQAView: React.FC<ChapterSectionQAViewProps> = ({
  user,
  chapters: chaptersProp,
  initialChapterId = null,
  onClearInitialChapter,
  onRefreshChapters,
}) => {
  const { language, t, dir } = useLanguage();
  const isPrivileged = user.role === 'teacher' || Boolean(user.isAdmin);
  const ForwardIcon = dir === 'rtl' ? ArrowLeft : ArrowRight;
  const BackIcon = dir === 'rtl' ? ArrowRight : ArrowLeft;

  const [selectedChapterId, setSelectedChapterId] = useState<number | null>(
    typeof initialChapterId === 'number' && initialChapterId >= 1 && initialChapterId <= 11
      ? initialChapterId
      : null
  );
  const [activeCategory, setActiveCategory] = useState<ChapterSectionQACategory>('exercises');
  const [selectedSectionId, setSelectedSectionId] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [revealedIds, setRevealedIds] = useState<Record<number, boolean>>({});

  const [items, setItems] = useState<ChapterSectionQA[]>([]);
  const [dynamicAttachments, setDynamicAttachments] = useState<ChapterQaAttachment[]>([]);
  const [countsByChapter, setCountsByChapter] = useState<ChapterSectionQACounts[]>([]);
  const [loading, setLoading] = useState(true);
  const [usingOfflineCache, setUsingOfflineCache] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Lazy PDF & Image viewer state
  const [activePdf, setActivePdf] = useState<{
    url: string;
    title: string;
    fileName: string;
  } | null>(null);
  const [activeImageGallery, setActiveImageGallery] = useState<{
    images: ImageViewerItem[];
    initialIndex: number;
  } | null>(null);
  const [failedThumbIds, setFailedThumbIds] = useState<Record<string, boolean>>({});

  // Teacher / Admin Q&A CRUD form state
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [formChapterId, setFormChapterId] = useState<number>(1);
  const [formCategory, setFormCategory] = useState<ChapterSectionQACategory>('exercises');
  const [formSectionId, setFormSectionId] = useState('');
  const [formSectionTitle, setFormSectionTitle] = useState('');
  const [formQuestion, setFormQuestion] = useState('');
  const [formAnswer, setFormAnswer] = useState('');
  const [formExplanation, setFormExplanation] = useState('');
  const [formSource, setFormSource] = useState('');
  const [saving, setSaving] = useState(false);

  // Teacher / Admin File Attachment upload form state
  const [showAttachForm, setShowAttachForm] = useState(false);
  const [attachChapterId, setAttachChapterId] = useState<number>(1);
  const [attachCategory, setAttachCategory] = useState<ChapterSectionQACategory>('exercises');
  const [attachSectionId, setAttachSectionId] = useState('');
  const [attachSectionTitle, setAttachSectionTitle] = useState('');
  const [attachTitle, setAttachTitle] = useState('');
  const [attachPageRange, setAttachPageRange] = useState('');
  const [attachFiles, setAttachFiles] = useState<File[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState(false);

  // Sync deep-link chapter if provided
  useEffect(() => {
    if (typeof initialChapterId === 'number' && initialChapterId >= 1 && initialChapterId <= 11) {
      setSelectedChapterId(initialChapterId);
      setSelectedSectionId('all');
      setSearchQuery('');
      onClearInitialChapter?.();
    }
  }, [initialChapterId, onClearInitialChapter]);

  // Exact 11 chapters identically named and ordered as Multiple Choice (chapters 1..11)
  const displayChapters = useMemo<Chapter[]>(() => {
    const fallback = getSnapshotFallbackChapters(language);
    if (!Array.isArray(chaptersProp) || chaptersProp.length === 0) {
      return fallback;
    }
    const byNum = new Map<number, Chapter>();
    for (const ch of fallback) {
      byNum.set(ch.chapter_number, ch);
    }
    for (const ch of chaptersProp) {
      if (ch && typeof ch.chapter_number === 'number') {
        byNum.set(ch.chapter_number, ch);
      }
    }
    return Array.from(byNum.values())
      .filter((c) => c.chapter_number >= 1 && c.chapter_number <= 11)
      .sort((a, b) => a.chapter_number - b.chapter_number);
  }, [chaptersProp, language]);

  const loadQa = useCallback(
    async (langOverride = language) => {
      setLoading(true);
      setError(null);
      setUsingOfflineCache(false);
      const cacheKey = `${CACHE_KEY_PREFIX}${langOverride}`;
      try {
        localStorage.removeItem('grade9hub_chapter_section_qa_v1');
        localStorage.removeItem('grade9hub_chapter_section_qa_cache_v1_en');
        localStorage.removeItem('grade9hub_chapter_section_qa_cache_v1_ku');
        localStorage.removeItem('grade9hub_chapter_section_qa_cache_v1_ar');
      } catch {
        // ignore localStorage cleanup errors
      }
      const readCached = (): ChapterSectionQAResponse | null => {
        try {
          const raw = localStorage.getItem(cacheKey);
          return raw ? (JSON.parse(raw) as ChapterSectionQAResponse) : null;
        } catch {
          return null;
        }
      };

      try {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          const cached = readCached();
          if (cached) {
            setItems(Array.isArray(cached.items) ? cached.items : []);
            setDynamicAttachments(Array.isArray(cached.attachments) ? cached.attachments : []);
            setCountsByChapter(Array.isArray(cached.countsByChapter) ? cached.countsByChapter : []);
            setUsingOfflineCache(true);
            return;
          }
        }
        const data = await apiFetch<ChapterSectionQAResponse>(
          `/api/chapter-section-qa?lang=${langOverride}`
        );
        setItems(Array.isArray(data?.items) ? data.items : []);
        setDynamicAttachments(Array.isArray(data?.attachments) ? data.attachments : []);
        setCountsByChapter(Array.isArray(data?.countsByChapter) ? data.countsByChapter : []);
        try {
          localStorage.setItem(cacheKey, JSON.stringify(data));
        } catch {
          // ignore localStorage quota errors
        }
      } catch (err) {
        const cached = readCached();
        if (cached) {
          setItems(Array.isArray(cached.items) ? cached.items : []);
          setDynamicAttachments(Array.isArray(cached.attachments) ? cached.attachments : []);
          setCountsByChapter(Array.isArray(cached.countsByChapter) ? cached.countsByChapter : []);
          setUsingOfflineCache(true);
        } else {
          setError(err instanceof Error ? err.message : 'Failed to load chapter Q&A.');
        }
      } finally {
        setLoading(false);
      }
    },
    [language]
  );

  useEffect(() => {
    void loadQa(language);
  }, [language, loadQa]);

  // Combine static manifest attachments (0 server/DB load) + teacher-uploaded attachments
  const allAttachments = useMemo<ChapterQaAttachment[]>(() => {
    const merged = [...STATIC_CHAPTER_QA_ATTACHMENTS, ...dynamicAttachments];
    return merged.sort(
      (a, b) => a.chapterId - b.chapterId || (a.sortOrder ?? 0) - (b.sortOrder ?? 0)
    );
  }, [dynamicAttachments]);

  // Attachment counts per chapter
  const fileCountsMap = useMemo(() => {
    const map = new Map<number, ChapterSectionQACounts>();
    for (let ch = 1; ch <= 11; ch += 1) {
      map.set(ch, {
        chapterId: ch,
        exercises: 0,
        section_review: 0,
        chapter_review: 0,
        total: 0,
      });
    }
    for (const att of allAttachments) {
      const bucket = map.get(att.chapterId);
      if (!bucket) continue;
      if (
        att.category === 'exercises' ||
        att.category === 'section_review' ||
        att.category === 'chapter_review'
      ) {
        bucket[att.category] += 1;
        bucket.total += 1;
      }
    }
    return map;
  }, [allAttachments]);

  // Keep Q&A counts synchronized either from API response or computed from items
  const countsMap = useMemo(() => {
    const map = new Map<number, ChapterSectionQACounts>();
    for (let ch = 1; ch <= 11; ch += 1) {
      map.set(ch, {
        chapterId: ch,
        exercises: 0,
        section_review: 0,
        chapter_review: 0,
        total: 0,
      });
    }
    if (countsByChapter.length > 0) {
      for (const c of countsByChapter) {
        if (c && typeof c.chapterId === 'number') {
          map.set(c.chapterId, {
            chapterId: c.chapterId,
            exercises: c.exercises || 0,
            section_review: c.section_review || 0,
            chapter_review: c.chapter_review || 0,
            total: c.total || 0,
          });
        }
      }
    } else {
      for (const item of items) {
        const bucket = map.get(item.chapterId);
        if (!bucket) continue;
        if (
          item.category === 'exercises' ||
          item.category === 'section_review' ||
          item.category === 'chapter_review'
        ) {
          bucket[item.category] += 1;
          bucket.total += 1;
        }
      }
    }
    return map;
  }, [countsByChapter, items]);

  const activeChapter = useMemo(
    () =>
      selectedChapterId !== null
        ? displayChapters.find((c) => c.chapter_number === selectedChapterId) || null
        : null,
    [displayChapters, selectedChapterId]
  );

  const chapterItems = useMemo(() => {
    if (selectedChapterId === null) return [];
    return items.filter((item) => item.chapterId === selectedChapterId);
  }, [items, selectedChapterId]);

  const chapterAttachments = useMemo(() => {
    if (selectedChapterId === null) return [];
    return allAttachments.filter((att) => att.chapterId === selectedChapterId);
  }, [allAttachments, selectedChapterId]);

  const categoryCounts = useMemo(() => {
    const counts = { exercises: 0, section_review: 0, chapter_review: 0 };
    for (const item of chapterItems) {
      if (item.category in counts) {
        counts[item.category] += 1;
      }
    }
    for (const att of chapterAttachments) {
      if (att.category in counts) {
        counts[att.category] += 1;
      }
    }
    return counts;
  }, [chapterAttachments, chapterItems]);

  const categoryItems = useMemo(
    () => chapterItems.filter((item) => item.category === activeCategory),
    [chapterItems, activeCategory]
  );

  const categoryAttachments = useMemo(
    () => chapterAttachments.filter((att) => att.category === activeCategory),
    [chapterAttachments, activeCategory]
  );

  // Extract distinct sections across BOTH Q&A items and answer attachments inside the active chapter & category
  const availableSections = useMemo(() => {
    if (activeCategory === 'chapter_review') return [];
    const seen = new Map<string, { key: string; label: string }>();
    let hasUnassigned = false;

    for (const item of categoryItems) {
      const sId = (item.sectionId || '').trim();
      const sTitle = (item.sectionTitle || '').trim();
      if (!sId && !sTitle) {
        hasUnassigned = true;
        continue;
      }
      const key = sId || sTitle;
      if (!seen.has(key)) {
        const label =
          sTitle ||
          (sId ? `${t.chapterSectionQa.sectionWord} ${sId}` : t.chapterSectionQa.unassignedSection);
        seen.set(key, { key, label });
      }
    }

    for (const att of categoryAttachments) {
      const sId = (att.sectionId || '').trim();
      const loc = getLocalizedAttachmentText(att, language);
      const sTitle = loc.sectionTitle;
      if (!sId && !sTitle) {
        hasUnassigned = true;
        continue;
      }
      const key = sId || sTitle;
      if (!seen.has(key)) {
        const label =
          sTitle ||
          (sId ? `${t.chapterSectionQa.sectionWord} ${sId}` : t.chapterSectionQa.unassignedSection);
        seen.set(key, { key, label });
      }
    }

    const list = Array.from(seen.values());
    if (hasUnassigned && list.length > 0) {
      list.push({ key: '__unassigned__', label: t.chapterSectionQa.unassignedSection });
    }
    return list;
  }, [
    activeCategory,
    categoryAttachments,
    categoryItems,
    language,
    t.chapterSectionQa.sectionWord,
    t.chapterSectionQa.unassignedSection,
  ]);

  // Reset section filter if switching to a category/chapter where the chosen section doesn't exist
  useEffect(() => {
    if (
      selectedSectionId !== 'all' &&
      !availableSections.some((sec) => sec.key === selectedSectionId)
    ) {
      setSelectedSectionId('all');
    }
  }, [availableSections, selectedSectionId]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return categoryItems.filter((item) => {
      if (activeCategory !== 'chapter_review' && selectedSectionId !== 'all') {
        const sId = (item.sectionId || '').trim();
        const sTitle = (item.sectionTitle || '').trim();
        const key = sId || sTitle || '__unassigned__';
        if (key !== selectedSectionId) return false;
      }
      if (!q) return true;
      const haystack = [
        item.questionText || '',
        item.answerText || '',
        item.explanationText || '',
        item.sectionTitle || '',
        item.sectionId || '',
        item.sourceLabel || '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [categoryItems, activeCategory, selectedSectionId, searchQuery]);

  const filteredAttachments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return categoryAttachments.filter((att) => {
      const loc = getLocalizedAttachmentText(att, language);
      if (activeCategory !== 'chapter_review' && selectedSectionId !== 'all') {
        const sId = (att.sectionId || '').trim();
        const key = sId || loc.sectionTitle || '__unassigned__';
        if (key !== selectedSectionId) return false;
      }
      if (!q) return true;
      const haystack = [
        att.title || '',
        loc.title,
        att.description || '',
        loc.description,
        loc.sectionTitle,
        att.sectionId || '',
        att.pageRange || '',
        att.fileName || '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [activeCategory, categoryAttachments, language, searchQuery, selectedSectionId]);

  // Build gallery list for Prev/Next stepping inside image zoom modal
  const zoomableImages = useMemo<ImageViewerItem[]>(() => {
    return filteredAttachments
      .filter((att) => att.fileType === 'image')
      .map((att) => {
        const loc = getLocalizedAttachmentText(att, language);
        const sizeStr = formatAttachmentBytes(att.sizeBytes);
        const metaParts = [
          t.chapterSectionQa.imageLabel,
          att.pageRange || '',
          sizeStr,
        ].filter(Boolean);
        return {
          id: att.id,
          url: att.url,
          title: loc.title,
          fileName: att.fileName,
          metaText: metaParts.join(' · '),
        };
      });
  }, [filteredAttachments, language, t.chapterSectionQa.imageLabel]);

  // Group items by section when showing 'all' in Exercises or Section Reviews and sections exist
  const groupedItems = useMemo(() => {
    if (activeCategory === 'chapter_review' || availableSections.length === 0) {
      return [{ key: 'flat', label: '', items: filteredItems }];
    }
    const groups = new Map<string, { key: string; label: string; items: ChapterSectionQA[] }>();
    for (const item of filteredItems) {
      const sId = (item.sectionId || '').trim();
      const sTitle = (item.sectionTitle || '').trim();
      const key = sId || sTitle || '__unassigned__';
      const label =
        sTitle ||
        (sId ? `${t.chapterSectionQa.sectionWord} ${sId}` : t.chapterSectionQa.unassignedSection);
      if (!groups.has(key)) {
        groups.set(key, { key, label, items: [] });
      }
      groups.get(key)!.items.push(item);
    }
    return Array.from(groups.values());
  }, [
    activeCategory,
    availableSections.length,
    filteredItems,
    t.chapterSectionQa.sectionWord,
    t.chapterSectionQa.unassignedSection,
  ]);

  const allVisibleRevealed =
    filteredItems.length > 0 && filteredItems.every((item) => Boolean(revealedIds[item.id]));

  const toggleRevealAll = () => {
    setRevealedIds((prev) => {
      const next = { ...prev };
      const targetState = !allVisibleRevealed;
      for (const item of filteredItems) {
        next[item.id] = targetState;
      }
      return next;
    });
  };

  const toggleRevealOne = (id: number) => {
    setRevealedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const openChapter = (chapterNumber: number) => {
    setSelectedChapterId(chapterNumber);
    setSelectedSectionId('all');
    setSearchQuery('');
    setStatusMsg(null);
    setError(null);
    const counts = countsMap.get(chapterNumber);
    const fCounts = fileCountsMap.get(chapterNumber);
    const exTotal = (counts?.exercises || 0) + (fCounts?.exercises || 0);
    const srTotal = (counts?.section_review || 0) + (fCounts?.section_review || 0);
    const crTotal = (counts?.chapter_review || 0) + (fCounts?.chapter_review || 0);
    if (exTotal > 0) setActiveCategory('exercises');
    else if (srTotal > 0) setActiveCategory('section_review');
    else if (crTotal > 0) setActiveCategory('chapter_review');
    else setActiveCategory('exercises');
  };

  const openAttachFilesForm = () => {
    setShowForm(false);
    setEditingId(null);
    setAttachChapterId(selectedChapterId ?? 1);
    setAttachCategory(selectedChapterId !== null ? activeCategory : 'exercises');
    const chosenSec =
      selectedChapterId !== null && selectedSectionId !== 'all' && selectedSectionId !== '__unassigned__'
        ? selectedSectionId
        : '';
    const secMatch = availableSections.find((s) => s.key === chosenSec);
    setAttachSectionId(chosenSec);
    setAttachSectionTitle(secMatch?.label || '');
    setAttachTitle('');
    setAttachPageRange('');
    setAttachFiles([]);
    setShowAttachForm(true);
    setError(null);
    setStatusMsg(null);
  };

  const openEditForm = (item: ChapterSectionQA) => {
    setShowAttachForm(false);
    setEditingId(item.id);
    setFormChapterId(item.chapterId);
    setFormCategory(item.category);
    setFormSectionId(item.sectionId || '');
    setFormSectionTitle(item.raw_section_title ?? item.sectionTitle ?? '');
    setFormQuestion(item.raw_question_text ?? item.questionText ?? '');
    setFormAnswer(item.raw_answer_text ?? item.answerText ?? '');
    setFormExplanation(item.raw_explanation_text ?? item.explanationText ?? '');
    setFormSource(item.sourceLabel || '');
    setShowForm(true);
    setError(null);
    setStatusMsg(null);
  };

  const handleSaveItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formQuestion.trim() || !formAnswer.trim()) return;
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    try {
      const payload = {
        chapterId: formChapterId,
        category: formCategory,
        sectionId: formCategory === 'chapter_review' ? '' : formSectionId.trim(),
        sectionTitle: formCategory === 'chapter_review' ? '' : formSectionTitle.trim(),
        questionText: formQuestion.trim(),
        answerText: formAnswer.trim(),
        explanationText: formExplanation.trim(),
        sourceLabel: formSource.trim(),
      };
      if (editingId !== null) {
        await apiFetch(`/api/chapter-section-qa/${editingId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setStatusMsg(t.chapterSectionQa.updatedMsg);
      } else {
        await apiFetch('/api/chapter-section-qa', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setStatusMsg(t.chapterSectionQa.savedMsg);
      }
      setShowForm(false);
      setEditingId(null);
      await loadQa(language);
      await onRefreshChapters?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save Q&A item.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteItem = async (id: number) => {
    setError(null);
    setStatusMsg(null);
    try {
      await apiFetch(`/api/chapter-section-qa/${id}`, { method: 'DELETE' });
      setStatusMsg(t.chapterSectionQa.deletedMsg);
      await loadQa(language);
      await onRefreshChapters?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete Q&A item.');
    }
  };

  const handleUploadAttachments = async (e: React.FormEvent) => {
    e.preventDefault();
    if (attachFiles.length === 0) return;
    setUploadingFiles(true);
    setError(null);
    setStatusMsg(null);
    try {
      const formData = new FormData();
      formData.append('chapterId', String(attachChapterId));
      formData.append('category', attachCategory);
      if (attachCategory !== 'chapter_review') {
        formData.append('sectionId', attachSectionId.trim());
        formData.append('sectionTitle', attachSectionTitle.trim());
      }
      if (attachTitle.trim()) {
        formData.append('title', attachTitle.trim());
      }
      if (attachPageRange.trim()) {
        formData.append('pageRange', attachPageRange.trim());
      }
      for (const file of attachFiles) {
        formData.append('files', file);
      }
      await apiFetch('/api/chapter-section-qa/attachments', {
        method: 'POST',
        body: formData,
      });
      setStatusMsg(t.chapterSectionQa.filesUploadedMsg);
      setShowAttachForm(false);
      setAttachFiles([]);
      setAttachTitle('');
      setAttachPageRange('');
      await loadQa(language);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload answer file(s).');
    } finally {
      setUploadingFiles(false);
    }
  };

  const handleDeleteAttachment = async (attId: string) => {
    setError(null);
    setStatusMsg(null);
    try {
      await apiFetch(`/api/chapter-section-qa/attachments/${encodeURIComponent(attId)}`, {
        method: 'DELETE',
      });
      setStatusMsg(t.chapterSectionQa.fileDeletedMsg);
      await loadQa(language);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete attachment.');
    }
  };

  const openImageModal = (attachmentId: string) => {
    const idx = zoomableImages.findIndex((img) => img.id === attachmentId);
    if (idx < 0 || zoomableImages.length === 0) return;
    setActiveImageGallery({ images: zoomableImages, initialIndex: idx });
  };

  const renderAdminForm = () => {
    if (!isPrivileged || !showForm) return null;
    return (
      <form
        onSubmit={handleSaveItem}
        className="rounded-2xl bg-white border border-[#E6DFD5] p-5 sm:p-6 space-y-4"
      >
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-base sm:text-lg font-bold text-[#1C1917]">
            {editingId !== null ? t.chapterSectionQa.editQaTitle : t.chapterSectionQa.addQaTitle}
          </h3>
          <button
            type="button"
            onClick={() => {
              setShowForm(false);
              setEditingId(null);
            }}
            aria-label={t.chapterSectionQa.cancelBtn}
            className="p-2 rounded-lg text-[#57534E] hover:text-[#1C1917] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className="block text-xs font-semibold text-[#1C1917] mb-1">
              {t.chapterSectionQa.targetChapterLabel}
            </label>
            <select
              value={formChapterId}
              onChange={(e) => setFormChapterId(Number(e.target.value))}
              className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3 py-2.5 text-sm text-[#1C1917]"
            >
              {displayChapters.map((ch) => (
                <option key={ch.chapter_number} value={ch.chapter_number}>
                  {t.home.chapterWord} {ch.chapter_number}: {ch.title}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-[#1C1917] mb-1">
              {t.chapterSectionQa.categoryLabel}
            </label>
            <select
              value={formCategory}
              onChange={(e) => setFormCategory(e.target.value as ChapterSectionQACategory)}
              className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3 py-2.5 text-sm font-semibold text-[#6B1118]"
            >
              <option value="exercises">{t.chapterSectionQa.tabExercises}</option>
              <option value="section_review">{t.chapterSectionQa.tabSectionReviews}</option>
              <option value="chapter_review">{t.chapterSectionQa.tabChapterReview}</option>
            </select>
          </div>

          {formCategory !== 'chapter_review' && (
            <>
              <div>
                <label className="block text-xs font-semibold text-[#1C1917] mb-1">
                  {t.chapterSectionQa.sectionIdLabel}
                </label>
                <input
                  type="text"
                  value={formSectionId}
                  onChange={(e) => setFormSectionId(e.target.value)}
                  placeholder={t.chapterSectionQa.sectionIdPlaceholder}
                  className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3 py-2.5 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#1C1917] mb-1">
                  {t.chapterSectionQa.sectionTitleLabel}
                </label>
                <input
                  type="text"
                  value={formSectionTitle}
                  onChange={(e) => setFormSectionTitle(e.target.value)}
                  placeholder={t.chapterSectionQa.sectionTitlePlaceholder}
                  className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3 py-2.5 text-sm"
                />
              </div>
            </>
          )}
        </div>

        <div>
          <label className="block text-xs font-semibold text-[#1C1917] mb-1">
            {t.chapterSectionQa.questionLabel}
          </label>
          <textarea
            rows={2}
            required
            value={formQuestion}
            onChange={(e) => setFormQuestion(e.target.value)}
            className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5 text-sm"
          />
        </div>

        <div>
          <label className="block text-xs font-semibold text-[#1C1917] mb-1">
            {t.chapterSectionQa.answerLabelField}
          </label>
          <textarea
            rows={2}
            required
            value={formAnswer}
            onChange={(e) => setFormAnswer(e.target.value)}
            className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5 text-sm"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-semibold text-[#1C1917] mb-1">
              {t.chapterSectionQa.explanationLabelField}
            </label>
            <textarea
              rows={2}
              value={formExplanation}
              onChange={(e) => setFormExplanation(e.target.value)}
              className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#1C1917] mb-1">
              {t.chapterSectionQa.sourceLabelField}
            </label>
            <input
              type="text"
              value={formSource}
              onChange={(e) => setFormSource(e.target.value)}
              placeholder={t.chapterSectionQa.sourcePlaceholder}
              className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5 text-sm"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 rounded-xl bg-[#6B1118] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] disabled:opacity-60 cursor-pointer min-h-[44px]"
          >
            <Save className="w-4 h-4 text-[#E5B742]" />
            <span>
              {saving
                ? t.chapterSectionQa.savingBtn
                : editingId !== null
                ? t.chapterSectionQa.updateQaBtn
                : t.chapterSectionQa.saveQaBtn}
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              setShowForm(false);
              setEditingId(null);
            }}
            className="rounded-xl border border-[#E6DFD5] bg-white px-4 py-2.5 text-sm font-semibold text-[#57534E] hover:text-[#1C1917] cursor-pointer min-h-[44px]"
          >
            {t.chapterSectionQa.cancelBtn}
          </button>
        </div>
      </form>
    );
  };

  const renderAttachFilesForm = () => {
    if (!isPrivileged || !showAttachForm) return null;
    return (
      <form
        onSubmit={handleUploadAttachments}
        className="rounded-2xl bg-white border border-[#E6DFD5] p-5 sm:p-6 space-y-4"
      >
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-base sm:text-lg font-bold text-[#1C1917]">
            {t.chapterSectionQa.attachFilesModalTitle}
          </h3>
          <button
            type="button"
            onClick={() => setShowAttachForm(false)}
            aria-label={t.chapterSectionQa.cancelBtn}
            className="p-2 rounded-lg text-[#57534E] hover:text-[#1C1917] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className="block text-xs font-semibold text-[#1C1917] mb-1">
              {t.chapterSectionQa.targetChapterLabel}
            </label>
            <select
              value={attachChapterId}
              onChange={(e) => setAttachChapterId(Number(e.target.value))}
              className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3 py-2.5 text-sm text-[#1C1917]"
            >
              {displayChapters.map((ch) => (
                <option key={ch.chapter_number} value={ch.chapter_number}>
                  {t.home.chapterWord} {ch.chapter_number}: {ch.title}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-[#1C1917] mb-1">
              {t.chapterSectionQa.categoryLabel}
            </label>
            <select
              value={attachCategory}
              onChange={(e) => setAttachCategory(e.target.value as ChapterSectionQACategory)}
              className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3 py-2.5 text-sm font-semibold text-[#6B1118]"
            >
              <option value="exercises">{t.chapterSectionQa.tabExercises}</option>
              <option value="section_review">{t.chapterSectionQa.tabSectionReviews}</option>
              <option value="chapter_review">{t.chapterSectionQa.tabChapterReview}</option>
            </select>
          </div>

          {attachCategory !== 'chapter_review' && (
            <>
              <div>
                <label className="block text-xs font-semibold text-[#1C1917] mb-1">
                  {t.chapterSectionQa.sectionIdLabel}
                </label>
                <input
                  type="text"
                  value={attachSectionId}
                  onChange={(e) => setAttachSectionId(e.target.value)}
                  placeholder={t.chapterSectionQa.sectionIdPlaceholder}
                  className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3 py-2.5 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#1C1917] mb-1">
                  {t.chapterSectionQa.sectionTitleLabel}
                </label>
                <input
                  type="text"
                  value={attachSectionTitle}
                  onChange={(e) => setAttachSectionTitle(e.target.value)}
                  placeholder={t.chapterSectionQa.sectionTitlePlaceholder}
                  className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3 py-2.5 text-sm"
                />
              </div>
            </>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-semibold text-[#1C1917] mb-1">
              {t.chapterSectionQa.fileTitleLabel}
            </label>
            <input
              type="text"
              value={attachTitle}
              onChange={(e) => setAttachTitle(e.target.value)}
              placeholder={t.chapterSectionQa.fileTitlePlaceholder}
              className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#1C1917] mb-1">
              {t.chapterSectionQa.pageRangeLabel}
            </label>
            <input
              type="text"
              value={attachPageRange}
              onChange={(e) => setAttachPageRange(e.target.value)}
              placeholder={t.chapterSectionQa.pageRangePlaceholder}
              className="w-full rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5 text-sm"
            />
          </div>
        </div>

        <div>
          <label className="block text-xs font-semibold text-[#1C1917] mb-1.5">
            {t.chapterSectionQa.selectFilesLabel}
          </label>
          <input
            type="file"
            multiple
            required
            accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
            onChange={(e) => setAttachFiles(Array.from(e.target.files || []))}
            className="block w-full rounded-xl border border-dashed border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-3 text-sm text-[#1C1917] file:me-3 file:rounded-lg file:border-0 file:bg-[#6B1118] file:px-3.5 file:py-1.5 file:text-xs file:font-semibold file:text-white cursor-pointer"
          />
          {attachFiles.length > 0 && (
            <p className="mt-2 text-xs text-[#57534E] tabular-nums">
              {attachFiles.map((f) => `${f.name} (${formatAttachmentBytes(f.size)})`).join(' · ')}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="submit"
            disabled={uploadingFiles || attachFiles.length === 0}
            className="inline-flex items-center gap-2 rounded-xl bg-[#6B1118] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] disabled:opacity-60 cursor-pointer min-h-[44px]"
          >
            <Upload className="w-4 h-4 text-[#E5B742]" />
            <span>
              {uploadingFiles ? t.chapterSectionQa.uploadingFilesBtn : t.chapterSectionQa.uploadFilesBtn}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setShowAttachForm(false)}
            className="rounded-xl border border-[#E6DFD5] bg-white px-4 py-2.5 text-sm font-semibold text-[#57534E] hover:text-[#1C1917] cursor-pointer min-h-[44px]"
          >
            {t.chapterSectionQa.cancelBtn}
          </button>
        </div>
      </form>
    );
  };

  const renderAttachmentsSection = () => {
    if (filteredAttachments.length === 0) {
      if (filteredItems.length === 0) {
        return null;
      }
      return (
        <div className="rounded-2xl bg-[#FAF8F5] border border-[#E6DFD5] p-5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <FileText className="w-5 h-5 text-[#D9A62E] shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-bold text-[#1C1917]">
                {t.chapterSectionQa.noFilesAttachedTitle}
              </h3>
              <p className="text-xs text-[#57534E] mt-0.5">
                {t.chapterSectionQa.noFilesAttachedDesc}
              </p>
            </div>
          </div>
          {isPrivileged && (
            <button
              type="button"
              onClick={openAttachFilesForm}
              className="inline-flex items-center gap-2 rounded-xl border border-[#E6DFD5] bg-white px-3.5 py-2 text-xs font-semibold text-[#6B1118] hover:border-[#6B1118] cursor-pointer min-h-[40px] whitespace-nowrap shrink-0"
            >
              <Paperclip className="w-3.5 h-3.5" />
              <span>{t.chapterSectionQa.attachFilesBtn}</span>
            </button>
          )}
        </div>
      );
    }

    return (
      <section className="space-y-3.5" aria-label={t.chapterSectionQa.answerFilesHeading}>
        <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#E6DFD5]">
          <h3 className="text-sm font-bold text-[#6B1118]">
            {t.chapterSectionQa.answerFilesHeading}
          </h3>
          <span className="text-xs font-medium text-[#57534E] tabular-nums">
            {filteredAttachments.length} {t.chapterSectionQa.filesCount}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredAttachments.map((att) => {
            const loc = getLocalizedAttachmentText(att, language);
            const sizeText = formatAttachmentBytes(att.sizeBytes);
            const downloadHref = getAttachmentDownloadHref(att.url, att.fileName);
            const isPdf = att.fileType === 'pdf';
            const thumbFailed = Boolean(failedThumbIds[att.id]);
            const metaLine = [
              isPdf ? t.chapterSectionQa.pdfLabel : t.chapterSectionQa.imageLabel,
              loc.sectionTitle || (att.sectionId ? `${t.chapterSectionQa.sectionWord} ${att.sectionId}` : ''),
              att.pageRange || '',
              sizeText,
            ]
              .filter(Boolean)
              .join(' · ');

            return (
              <article
                key={att.id}
                className="rounded-2xl bg-white border border-[#E6DFD5] p-4 flex flex-col justify-between gap-3.5"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      {isPdf ? (
                        <FileText className="w-5 h-5 text-[#6B1118] shrink-0 mt-0.5" />
                      ) : (
                        <FileImage className="w-5 h-5 text-[#6B1118] shrink-0 mt-0.5" />
                      )}
                      <div className="min-w-0">
                        <p className="text-xs text-[#57534E] tabular-nums truncate">{metaLine}</p>
                        <h4 className="text-sm sm:text-base font-bold text-[#1C1917] leading-snug mt-0.5">
                          {loc.title}
                        </h4>
                        {loc.description && (
                          <p className="text-xs text-[#57534E] mt-1 leading-relaxed">
                            {loc.description}
                          </p>
                        )}
                      </div>
                    </div>

                    {isPrivileged && att.source === 'teacher' && (
                      <button
                        type="button"
                        onClick={() => handleDeleteAttachment(att.id)}
                        aria-label={`Delete ${loc.title}`}
                        className="p-2 text-[#57534E] hover:text-[#DC2626] rounded-lg cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>

                  {!isPdf && (
                    <button
                      type="button"
                      onClick={() => openImageModal(att.id)}
                      className="group relative block w-full overflow-hidden rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] cursor-zoom-in text-start"
                    >
                      {thumbFailed ? (
                        <div className="h-44 w-full flex flex-col items-center justify-center gap-2 p-4 text-center">
                          <FileImage className="w-8 h-8 text-[#D9A62E]" />
                          <span className="text-xs font-medium text-[#57534E]">{loc.title}</span>
                        </div>
                      ) : (
                        <img
                          src={att.url}
                          alt={loc.title}
                          loading="lazy"
                          decoding="async"
                          referrerPolicy="no-referrer"
                          onError={() =>
                            setFailedThumbIds((prev) => ({ ...prev, [att.id]: true }))
                          }
                          className="w-full h-48 object-contain bg-white"
                        />
                      )}
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {isPdf ? (
                    <button
                      type="button"
                      onClick={() =>
                        setActivePdf({
                          url: att.url,
                          title: loc.title,
                          fileName: att.fileName,
                        })
                      }
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[#6B1118] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#530D12] cursor-pointer min-h-[40px] whitespace-nowrap shrink-0"
                    >
                      <Eye className="w-3.5 h-3.5 text-[#E5B742]" />
                      <span>{t.chapterSectionQa.previewPdfBtn}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => openImageModal(att.id)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[#6B1118] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#530D12] cursor-pointer min-h-[40px] whitespace-nowrap shrink-0"
                    >
                      <Maximize2 className="w-3.5 h-3.5 text-[#E5B742]" />
                      <span>{t.chapterSectionQa.tapToZoomBtn}</span>
                    </button>
                  )}

                  <a
                    href={att.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2 text-xs font-semibold text-[#1C1917] hover:border-[#6B1118] min-h-[40px] whitespace-nowrap shrink-0"
                  >
                    <ExternalLink className="w-3.5 h-3.5 text-[#6B1118]" />
                    <span>{t.chapterSectionQa.openFileBtn}</span>
                  </a>

                  <a
                    href={downloadHref}
                    download={att.fileName}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2 text-xs font-semibold text-[#1C1917] hover:border-[#6B1118] min-h-[40px] whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5 text-[#6B1118]" />
                    <span>{t.chapterSectionQa.downloadFileBtn}</span>
                  </a>
                </div>
              </article>
            );
          })}
        </div>
      </section>
    );
  };

  // ---------------- VIEW 1: 11-CHAPTER DIRECTORY (IDENTICAL NAMES TO MULTIPLE CHOICE) ----------------
  if (selectedChapterId === null) {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-2xl sm:text-3xl font-bold text-[#1C1917]">
              {t.chapterSectionQa.title}
            </h2>
            <p className="text-sm text-[#57534E] mt-1">{t.chapterSectionQa.subtitle}</p>
          </div>

          {isPrivileged && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={openAttachFilesForm}
                className="inline-flex items-center gap-2 rounded-xl bg-[#6B1118] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] cursor-pointer min-h-[44px] whitespace-nowrap shrink-0"
              >
                <Paperclip className="w-4 h-4 text-[#E5B742]" />
                <span>{t.chapterSectionQa.attachFilesBtn}</span>
              </button>
            </div>
          )}
        </div>

        {statusMsg && (
          <div className="rounded-xl border border-[#059669]/30 bg-[#ECFDF5] px-4 py-3 text-sm text-[#065F46]">
            {statusMsg}
          </div>
        )}
        {error && (
          <div className="rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2] px-4 py-3 text-sm text-[#991B1B]">
            {error}
          </div>
        )}
        {usingOfflineCache && (
          <div className="rounded-xl border border-[#D9A62E]/40 bg-[#FAF8F5] px-4 py-3 flex items-center gap-2.5 text-xs sm:text-sm text-[#57534E]">
            <WifiOff className="w-4 h-4 text-[#D9A62E] shrink-0" />
            <span>{t.chapterSectionQa.offlineNotice}</span>
          </div>
        )}

        {renderAttachFilesForm()}
        {renderAdminForm()}

        {loading && items.length === 0 && allAttachments.length === 0 ? (
          <div className="rounded-2xl bg-white border border-[#E6DFD5] p-10 text-center text-sm text-[#57534E]">
            {t.chapterSectionQa.loadingMsg}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {displayChapters.map((ch) => {
              const counts = countsMap.get(ch.chapter_number) || {
                chapterId: ch.chapter_number,
                exercises: 0,
                section_review: 0,
                chapter_review: 0,
                total: 0,
              };
              const fCounts = fileCountsMap.get(ch.chapter_number) || {
                chapterId: ch.chapter_number,
                exercises: 0,
                section_review: 0,
                chapter_review: 0,
                total: 0,
              };
              return (
                <button
                  key={ch.chapter_number}
                  type="button"
                  onClick={() => openChapter(ch.chapter_number)}
                  className="text-start rounded-2xl bg-white border border-[#E6DFD5] p-5 hover:border-[#6B1118] transition-colors flex flex-col justify-between gap-4 cursor-pointer"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 text-xs text-[#6B1118] font-bold">
                      <span className="tabular-nums">
                        {t.home.chapterWord} {ch.chapter_number}
                      </span>
                      <span className="text-[#57534E] font-medium tabular-nums">
                        {counts.total > 0
                          ? `${counts.total} ${t.chapterSectionQa.itemsCount} · `
                          : ''}
                        {fCounts.total} {t.chapterSectionQa.filesCount}
                      </span>
                    </div>
                    <h3 className="mt-2 text-base font-bold text-[#1C1917] leading-snug">
                      {ch.title}
                    </h3>
                    {ch.description && (
                      <p className="mt-1 text-xs text-[#57534E] line-clamp-2">{ch.description}</p>
                    )}
                  </div>

                  <div className="pt-3 border-t border-[#E6DFD5] space-y-2.5">
                    <p className="text-xs text-[#57534E] tabular-nums">
                      {t.chapterSectionQa.tabExercises}:{' '}
                      <strong className="text-[#1C1917]">
                        {counts.exercises + fCounts.exercises}
                      </strong>
                      {' · '}
                      {t.chapterSectionQa.tabSectionReviews}:{' '}
                      <strong className="text-[#1C1917]">
                        {counts.section_review + fCounts.section_review}
                      </strong>
                      {' · '}
                      {t.chapterSectionQa.tabChapterReview}:{' '}
                      <strong className="text-[#1C1917]">
                        {counts.chapter_review + fCounts.chapter_review}
                      </strong>
                    </p>
                    <div className="flex items-center justify-end text-xs font-semibold text-[#6B1118] gap-1">
                      <span>{t.chapterSectionQa.openChapterBtn}</span>
                      <ForwardIcon className="w-3.5 h-3.5" />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // ---------------- VIEW 2: INSIDE SELECTED CHAPTER ----------------
  const chapterDisplayTitle = activeChapter?.title || `${t.home.chapterWord} ${selectedChapterId}`;

  return (
    <div className="space-y-6">
      {/* Header & Back Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1.5">
          <button
            type="button"
            onClick={() => {
              setSelectedChapterId(null);
              setSelectedSectionId('all');
              setSearchQuery('');
            }}
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#6B1118] hover:underline cursor-pointer"
          >
            <BackIcon className="w-4 h-4" />
            <span>{t.chapterSectionQa.all11ChaptersBack}</span>
          </button>

          <h2 className="text-2xl sm:text-3xl font-bold text-[#1C1917]">
            {t.home.chapterWord} {selectedChapterId}: {chapterDisplayTitle}
          </h2>
          {activeChapter?.description && (
            <p className="text-sm text-[#57534E]">{activeChapter.description}</p>
          )}
        </div>

        {isPrivileged && (
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={openAttachFilesForm}
              className="inline-flex items-center gap-2 rounded-xl bg-[#6B1118] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] cursor-pointer min-h-[44px] whitespace-nowrap shrink-0"
            >
              <Paperclip className="w-4 h-4 text-[#E5B742]" />
              <span>{t.chapterSectionQa.attachFilesBtn}</span>
            </button>
          </div>
        )}
      </div>

      {statusMsg && (
        <div className="rounded-xl border border-[#059669]/30 bg-[#ECFDF5] px-4 py-3 text-sm text-[#065F46]">
          {statusMsg}
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2] px-4 py-3 text-sm text-[#991B1B]">
          {error}
        </div>
      )}
      {usingOfflineCache && (
        <div className="rounded-xl border border-[#D9A62E]/40 bg-[#FAF8F5] px-4 py-3 flex items-center gap-2.5 text-xs sm:text-sm text-[#57534E]">
          <WifiOff className="w-4 h-4 text-[#D9A62E] shrink-0" />
          <span>{t.chapterSectionQa.offlineNotice}</span>
        </div>
      )}

      {renderAttachFilesForm()}
      {renderAdminForm()}

      {/* Sub-Section Tabs: Exercises | Section Reviews | Chapter Review */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {(
          [
            {
              id: 'exercises' as ChapterSectionQACategory,
              label: t.chapterSectionQa.tabExercises,
              count: categoryCounts.exercises,
              icon: ClipboardList,
            },
            {
              id: 'section_review' as ChapterSectionQACategory,
              label: t.chapterSectionQa.tabSectionReviews,
              count: categoryCounts.section_review,
              icon: Layers,
            },
            {
              id: 'chapter_review' as ChapterSectionQACategory,
              label: t.chapterSectionQa.tabChapterReview,
              count: categoryCounts.chapter_review,
              icon: FileCheck2,
            },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const isActive = activeCategory === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveCategory(tab.id);
                setSelectedSectionId('all');
              }}
              className={`text-start rounded-xl border px-4 py-3.5 flex items-center justify-between gap-3 transition-colors cursor-pointer min-h-[52px] ${
                isActive
                  ? 'border-[#6B1118] bg-[#6B1118] text-white'
                  : 'border-[#E6DFD5] bg-white text-[#1C1917] hover:border-[#6B1118]/50'
              }`}
            >
              <span className="inline-flex items-center gap-2.5 font-semibold text-sm whitespace-nowrap">
                <Icon
                  className={`w-4 h-4 shrink-0 ${isActive ? 'text-[#E5B742]' : 'text-[#6B1118]'}`}
                />
                <span>{tab.label}</span>
              </span>
              <span
                className={`text-xs font-bold tabular-nums ${
                  isActive ? 'text-[#E5B742]' : 'text-[#57534E]'
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Filter & Study Controls Bar */}
      <div className="rounded-2xl bg-white border border-[#E6DFD5] p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-4 h-4 text-[#57534E] absolute start-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t.chapterSectionQa.searchPlaceholder}
              className="w-full rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] ps-10 pe-16 py-2.5 text-sm text-[#1C1917] focus:outline-none focus:border-[#6B1118]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute end-2.5 top-1/2 -translate-y-1/2 text-xs font-semibold text-[#6B1118] hover:underline cursor-pointer"
              >
                {t.chapterSectionQa.clearSearch}
              </button>
            )}
          </div>

          {filteredItems.length > 0 && (
            <button
              type="button"
              onClick={toggleRevealAll}
              className="inline-flex items-center gap-2 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-4 py-2.5 text-sm font-semibold text-[#6B1118] hover:border-[#6B1118] cursor-pointer min-h-[44px] whitespace-nowrap shrink-0"
            >
              {allVisibleRevealed ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              <span>
                {allVisibleRevealed
                  ? t.chapterSectionQa.hideAllAnswers
                  : t.chapterSectionQa.showAllAnswers}
              </span>
            </button>
          )}
        </div>

        {/* Section Breakdown Tabs (for Exercises & Section Reviews) */}
        {availableSections.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[#E6DFD5]">
            <button
              type="button"
              onClick={() => setSelectedSectionId('all')}
              className={`rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 min-h-[38px] ${
                selectedSectionId === 'all'
                  ? 'bg-[#6B1118] text-white'
                  : 'border border-[#E6DFD5] bg-[#FAF8F5] text-[#57534E] hover:text-[#1C1917]'
              }`}
            >
              {t.chapterSectionQa.allSectionsFilter}
            </button>
            {availableSections.map((sec) => (
              <button
                key={sec.key}
                type="button"
                onClick={() => setSelectedSectionId(sec.key)}
                className={`rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 min-h-[38px] ${
                  selectedSectionId === sec.key
                    ? 'bg-[#6B1118] text-white'
                    : 'border border-[#E6DFD5] bg-[#FAF8F5] text-[#57534E] hover:text-[#1C1917]'
                }`}
              >
                {sec.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Answer Files (PDF & Images) + Questions List / Empty State */}
      {renderAttachmentsSection()}

      {loading && items.length === 0 && filteredAttachments.length === 0 ? (
        <div className="rounded-2xl bg-white border border-[#E6DFD5] p-10 text-center text-sm text-[#57534E]">
          {t.chapterSectionQa.loadingMsg}
        </div>
      ) : filteredItems.length === 0 && filteredAttachments.length === 0 ? (
        <div className="rounded-2xl bg-white border border-[#E6DFD5] p-10 text-center space-y-3">
          <BookOpen className="w-10 h-10 text-[#D9A62E] mx-auto" />
          <h3 className="text-lg font-bold text-[#1C1917]">
            {t.chapterSectionQa.noFilesAttachedTitle}
          </h3>
          <p className="text-sm text-[#57534E] max-w-md mx-auto">
            {searchQuery.trim() || selectedSectionId !== 'all'
              ? t.chapterSectionQa.emptySearchDesc
              : t.chapterSectionQa.noFilesAttachedDesc}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            {(searchQuery.trim() || selectedSectionId !== 'all') && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setSelectedSectionId('all');
                }}
                className="inline-flex items-center gap-2 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-4 py-2 text-sm font-semibold text-[#6B1118] hover:border-[#6B1118] cursor-pointer min-h-[40px]"
              >
                {t.chapterSectionQa.clearFiltersBtn}
              </button>
            )}
            {isPrivileged && !searchQuery.trim() && (
              <button
                type="button"
                onClick={openAttachFilesForm}
                className="inline-flex items-center gap-2 rounded-xl bg-[#6B1118] px-4 py-2 text-sm font-semibold text-white hover:bg-[#530D12] cursor-pointer min-h-[40px]"
              >
                <Paperclip className="w-4 h-4 text-[#E5B742]" />
                <span>{t.chapterSectionQa.attachFilesBtn}</span>
              </button>
            )}
          </div>
        </div>
      ) : filteredItems.length > 0 ? (
        <div className="space-y-6">
          {groupedItems.map((group) => (
            <div key={group.key} className="space-y-3.5">
              {group.label && (
                <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#E6DFD5]">
                  <h3 className="text-sm font-bold text-[#6B1118]">{group.label}</h3>
                  <span className="text-xs font-medium text-[#57534E] tabular-nums">
                    {group.items.length} {t.chapterSectionQa.itemsCount}
                  </span>
                </div>
              )}

              <div className="space-y-3.5">
                {group.items.map((item, idx) => {
                  const isRevealed = Boolean(revealedIds[item.id]);
                  const sectionMeta =
                    (item.sectionTitle || '').trim() ||
                    (item.sectionId
                      ? `${t.chapterSectionQa.sectionWord} ${item.sectionId}`
                      : '');
                  return (
                    <article
                      key={item.id}
                      className="rounded-2xl bg-white border border-[#E6DFD5] p-5 space-y-3.5"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1.5 min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2 text-xs text-[#57534E]">
                            <span className="font-bold text-[#6B1118] tabular-nums">
                              Q{idx + 1}
                            </span>
                            {sectionMeta && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-medium text-[#1C1917]">{sectionMeta}</span>
                              </>
                            )}
                            {item.sourceLabel && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{item.sourceLabel}</span>
                              </>
                            )}
                          </div>

                          <h4 className="text-base font-semibold text-[#1C1917] leading-relaxed">
                            <ScientificText text={item.questionText || ''} />
                          </h4>
                        </div>

                        {isPrivileged && (
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => openEditForm(item)}
                              aria-label={t.chapterSectionQa.editQaTitle}
                              className="p-2 text-[#57534E] hover:text-[#6B1118] rounded-lg cursor-pointer"
                            >
                              <Edit3 className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteItem(item.id)}
                              aria-label="Delete Q&A item"
                              className="p-2 text-[#57534E] hover:text-[#DC2626] rounded-lg cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-3">
                        <button
                          type="button"
                          onClick={() => toggleRevealOne(item.id)}
                          className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs sm:text-sm font-semibold transition-colors cursor-pointer min-h-[40px] ${
                            isRevealed
                              ? 'bg-[#6B1118] text-white'
                              : 'border border-[#E6DFD5] bg-[#FAF8F5] text-[#6B1118] hover:border-[#6B1118]'
                          }`}
                        >
                          {isRevealed ? (
                            <EyeOff className="w-4 h-4" />
                          ) : (
                            <Eye className="w-4 h-4" />
                          )}
                          <span>
                            {isRevealed
                              ? t.chapterSectionQa.hideAnswer
                              : t.chapterSectionQa.showAnswer}
                          </span>
                        </button>
                      </div>

                      {isRevealed && (
                        <div className="rounded-xl border border-[#059669]/30 bg-[#ECFDF5] p-4 space-y-2">
                          <p className="text-sm font-semibold text-[#065F46] leading-relaxed">
                            <span className="font-bold">{t.chapterSectionQa.answerLabel}:</span>{' '}
                            <ScientificText text={item.answerText || ''} />
                          </p>
                          {(item.explanationText || '').trim() && (
                            <p className="text-xs sm:text-sm text-[#1C1917] pt-2 border-t border-[#059669]/20 leading-relaxed">
                              <strong className="text-[#6B1118]">
                                {t.chapterSectionQa.explanationLabel}:
                              </strong>{' '}
                              <ScientificText text={item.explanationText || ''} />
                            </p>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {/* Lazy-Loaded In-App PDF & Full-Screen Zoom Image Viewers */}
      {activePdf && (
        <PreviewErrorBoundary
          resetKey={activePdf.url}
          fallback={
            <div
              className="fixed inset-0 z-50 h-dvh max-h-dvh overflow-hidden flex flex-col bg-[#1C1917]/95"
              role="dialog"
              aria-modal="true"
              aria-label={activePdf.title}
            >
              <header className="flex items-center justify-between gap-2 border-b border-white/10 bg-[#1C1917] px-3 py-2 sm:px-5 text-white shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <button
                    type="button"
                    onClick={() => setActivePdf(null)}
                    aria-label={t.textbooks.closeReaderBtn}
                    className="inline-flex items-center justify-center rounded-lg border border-white/15 bg-white/5 p-2 text-white hover:bg-white/15 min-h-[38px] min-w-[38px] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                  <h3 className="text-sm sm:text-base font-bold truncate text-white">
                    {activePdf.title}
                  </h3>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <a
                    href={activePdf.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/15 min-h-[38px]"
                  >
                    <ExternalLink className="w-3.5 h-3.5 text-[#E5B742]" />
                    <span>{t.chapterSectionQa.openFileBtn}</span>
                  </a>
                  <a
                    href={getAttachmentDownloadHref(activePdf.url, activePdf.fileName)}
                    download={activePdf.fileName}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#6B1118] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#82161E] min-h-[38px]"
                  >
                    <Download className="w-3.5 h-3.5 text-[#E5B742]" />
                    <span>{t.chapterSectionQa.downloadFileBtn}</span>
                  </a>
                </div>
              </header>
              <div className="flex-1 min-h-0 p-2 sm:p-4 bg-[#24201E] flex flex-col">
                <iframe
                  src={activePdf.url}
                  title={activePdf.title}
                  className="w-full flex-1 min-h-0 rounded-xl border border-white/10 bg-white"
                />
              </div>
            </div>
          }
        >
          <Suspense
            fallback={
              <PreviewLoadingOverlay
                title={activePdf.title}
                loadingText={t.textbooks.loadingPageMsg}
                closeLabel={t.textbooks.closeReaderBtn}
                onClose={() => setActivePdf(null)}
              />
            }
          >
            <TextbookPdfViewerModal
              url={activePdf.url}
              title={activePdf.title}
              fileName={activePdf.fileName}
              isOfficialBook={false}
              onClose={() => setActivePdf(null)}
            />
          </Suspense>
        </PreviewErrorBoundary>
      )}

      {activeImageGallery && (
        <PreviewErrorBoundary
          resetKey={`${activeImageGallery.initialIndex}-${activeImageGallery.images[activeImageGallery.initialIndex]?.id || ''}`}
          fallback={(() => {
            const imgItem =
              activeImageGallery.images[activeImageGallery.initialIndex] ||
              activeImageGallery.images[0];
            if (!imgItem) return null;
            return (
              <div
                className="fixed inset-0 z-50 h-dvh max-h-dvh overflow-hidden flex flex-col bg-[#1C1917]/95"
                role="dialog"
                aria-modal="true"
                aria-label={imgItem.title}
              >
                <header className="flex items-center justify-between gap-2 border-b border-white/10 bg-[#1C1917] px-3 py-2 sm:px-5 text-white shrink-0">
                  <button
                    type="button"
                    onClick={() => setActiveImageGallery(null)}
                    aria-label={t.chapterSectionQa.closeZoomBtn}
                    className="inline-flex items-center justify-center rounded-lg border border-white/15 bg-white/5 p-2 text-white min-h-[38px] min-w-[38px] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                  <h3 className="text-sm sm:text-base font-bold truncate text-white flex-1">
                    {imgItem.title}
                  </h3>
                  <a
                    href={getAttachmentDownloadHref(imgItem.url, imgItem.fileName)}
                    download={imgItem.fileName}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#6B1118] px-3 py-1.5 text-xs font-semibold text-white min-h-[38px]"
                  >
                    <Download className="w-3.5 h-3.5 text-[#E5B742]" />
                    <span>{t.chapterSectionQa.downloadFileBtn}</span>
                  </a>
                </header>
                <div className="flex-1 min-h-0 flex items-center justify-center p-4 bg-[#24201E]">
                  <img
                    src={imgItem.url}
                    alt={imgItem.title}
                    className="max-h-full max-w-full object-contain rounded-xl bg-white"
                  />
                </div>
              </div>
            );
          })()}
        >
          <Suspense
            fallback={
              <PreviewLoadingOverlay
                title={
                  activeImageGallery.images[activeImageGallery.initialIndex]?.title ||
                  t.chapterSectionQa.imageLabel
                }
                loadingText={t.chapterSectionQa.loadingMsg}
                closeLabel={t.chapterSectionQa.closeZoomBtn}
                onClose={() => setActiveImageGallery(null)}
              />
            }
          >
            <ChapterQaImageViewerModal
              images={activeImageGallery.images}
              initialIndex={activeImageGallery.initialIndex}
              onClose={() => setActiveImageGallery(null)}
            />
          </Suspense>
        </PreviewErrorBoundary>
      )}
    </div>
  );
};
