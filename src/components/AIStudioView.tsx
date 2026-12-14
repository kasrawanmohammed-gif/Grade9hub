import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Check,
  Copy,
  Download,
  Globe,
  Image as ImageIcon,
  Maximize2,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { ApiError, apiFetch, streamAiTutorChat } from '../lib/api';
import { useLanguage } from '../contexts/LanguageContext';
import { formatMsg, TRANSLATIONS } from '../i18n/translations';
import {
  type AiResponseLanguageMode,
  detectPromptLanguage,
  detectTextDirection,
} from '../lib/aiLanguage';
import { useModalScrollLock } from '../lib/modalScrollLock';
import { AiMessageContent } from './AiMessageContent';
import type { ImageViewerItem } from './ChapterQaImageViewerModal';
import {
  ImageViewerShellFallback,
  PreviewErrorBoundary,
  PreviewLoadingOverlay,
  PreviewPortal,
} from './PreviewModalShell';

const ChapterQaImageViewerModal = lazy(() =>
  import('./ChapterQaImageViewerModal').then((m) => ({
    default: m.ChapterQaImageViewerModal,
  }))
);

interface ChatTurn {
  id: string;
  role: 'user' | 'model';
  text: string;
  model?: string;
}

const DEFAULT_MODEL_ID = 'gemini-3.5-flash-lite';

export const AIStudioView: React.FC = () => {
  const { t, language, dir } = useLanguage();
  const [activeTool, setActiveTool] = useState<'chat' | 'image'>('chat');

  const tutorRoles = useMemo(
    () => [
      {
        id: 'physics-tutor',
        label: t.aiStudio.roles.physicsTutorLabel,
        instruction: t.aiStudio.roles.physicsTutorInstruction,
      },
      {
        id: 'step-solver',
        label: t.aiStudio.roles.stepSolverLabel,
        instruction: t.aiStudio.roles.stepSolverInstruction,
      },
      {
        id: 'exam-coach',
        label: t.aiStudio.roles.examCoachLabel,
        instruction: t.aiStudio.roles.examCoachInstruction,
      },
      {
        id: 'lab-coach',
        label: t.aiStudio.roles.labCoachLabel,
        instruction: t.aiStudio.roles.labCoachInstruction,
      },
    ],
    [t]
  );

  const modelOptions = useMemo(
    () => [
      { id: 'gemini-3.5-flash-lite', label: t.aiStudio.models.flashLite, shortLabel: 'Gemini 3.5 Flash Lite' },
      { id: 'gemini-4-hydrogen', label: t.aiStudio.models.hydrogen, shortLabel: 'Gemini 4 Hydrogen' },
    ],
    [t]
  );

  const languageOptions = useMemo(
    () =>
      [
        { id: 'auto', label: t.aiStudio.langAuto, shortLabel: t.aiStudio.langAutoShort },
        { id: 'ku', label: t.aiStudio.langKu, shortLabel: 'کوردی' },
        { id: 'en', label: t.aiStudio.langEn, shortLabel: 'EN' },
        { id: 'ar', label: t.aiStudio.langAr, shortLabel: 'العربية' },
      ] as const,
    [t]
  );

  // Chatbot state
  const [selectedModel, setSelectedModel] = useState<string>(DEFAULT_MODEL_ID);
  const [responseLangMode, setResponseLangMode] = useState<AiResponseLanguageMode>('auto');
  const [selectedRoleId, setSelectedRoleId] = useState<string>('physics-tutor');
  const [customInstruction, setCustomInstruction] = useState<string>(
    t.aiStudio.roles.physicsTutorInstruction
  );
  const [isCustomEdited, setIsCustomEdited] = useState(false);
  const [history, setHistory] = useState<ChatTurn[]>([]);
  const [promptInput, setPromptInput] = useState('');
  const [chatLoading, setChatLoading] = useState(false);
  const [streamingReply, setStreamingReply] = useState('');
  const [chatError, setChatError] = useState<string | null>(null);
  const [retryPrompt, setRetryPrompt] = useState<string | null>(null);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false);

  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeSessionRef = useRef<number>(1);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useModalScrollLock(mobileSettingsOpen);

  useEffect(() => {
    if (!mobileSettingsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileSettingsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileSettingsOpen]);

  useEffect(() => {
    if (!isCustomEdited) {
      const found = tutorRoles.find((r) => r.id === selectedRoleId);
      if (found) setCustomInstruction(found.instruction);
    }
  }, [tutorRoles, selectedRoleId, isCustomEdited]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Keep textarea height synced cleanly with prompt content
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
  }, [promptInput]);

  // Image generator state
  const [imgPrompt, setImgPrompt] = useState('');
  const [imageSize, setImageSize] = useState<'1K' | '2K' | '4K'>('1K');
  const [aspectRatio, setAspectRatio] = useState<'1:1' | '16:9' | '4:3' | '3:4'>('16:9');
  const [generatedImages, setGeneratedImages] = useState<
    Array<{ id: string; url: string; prompt: string; size: string; caption?: string }>
  >([]);
  const [imgLoading, setImgLoading] = useState(false);
  const [imgError, setImgError] = useState<string | null>(null);
  const [activeDiagramIndex, setActiveDiagramIndex] = useState<number | null>(null);

  const diagramViewerImages = useMemo<ImageViewerItem[]>(
    () =>
      generatedImages.map((img) => ({
        id: img.id,
        url: img.url,
        title: img.prompt,
        fileName: `grade9hub-diagram-${img.size}.${img.url.startsWith('data:image/svg+xml') ? 'svg' : 'png'}`,
        metaText: `${img.size} Diagram`,
      })),
    [generatedImages]
  );

  const handleRoleChange = (roleId: string) => {
    setSelectedRoleId(roleId);
    setIsCustomEdited(false);
    const found = tutorRoles.find((r) => r.id === roleId);
    if (found) setCustomInstruction(found.instruction);
  };

  const handleStartNewSession = () => {
    activeSessionRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setChatLoading(false);
    setHistory([]);
    setStreamingReply('');
    setChatError(null);
    setRetryPrompt(null);
    setCopiedTurnId(null);
    setMobileSettingsOpen(false);
  };

  const handleCopyTurn = async (turn: ChatTurn) => {
    try {
      await navigator.clipboard.writeText(turn.text);
      setCopiedTurnId(turn.id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedTurnId((curr) => (curr === turn.id ? null : curr));
      }, 2000);
    } catch {
      // Clipboard API may be blocked in restricted iframes
    }
  };

  const resolveLocalizedChatError = (
    err: unknown,
    promptText: string,
    priorHistory: ChatTurn[]
  ): string => {
    const detected = detectPromptLanguage(
      promptText,
      priorHistory.map((turn) => ({ role: turn.role, text: turn.text }))
    ).language;

    const localeKey =
      responseLangMode === 'ku' || responseLangMode === 'ar' || responseLangMode === 'en'
        ? responseLangMode
        : detected === 'ku' || detected === 'ar' || detected === 'en'
        ? detected
        : language;

    const errLocale = TRANSLATIONS[localeKey]?.aiStudio ?? t.aiStudio;

    if (err instanceof ApiError) {
      const code = typeof err.data?.code === 'string' ? err.data.code : '';
      if (code === 'AI_TIMEOUT' || err.status === 408 || err.status === 504) {
        return errLocale.errorTimeout;
      }
      if (code === 'AI_OFFLINE') {
        return errLocale.errorOffline;
      }
      if (code === 'AI_UNREACHABLE') {
        return errLocale.errorUnreachable;
      }
      if (code === 'AI_UNAVAILABLE' || err.status === 429 || err.status === 503) {
        return errLocale.errorUnavailable;
      }
      if (err.status >= 400 && err.status < 500 && err.message) {
        return err.message;
      }
      return errLocale.errorGeneric;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return errLocale.errorOffline;
    }

    if (err instanceof TypeError) {
      return errLocale.errorUnreachable;
    }

    return errLocale.errorGeneric;
  };

  const submitChatPrompt = async (rawMessage: string) => {
    const message = rawMessage.trim();
    if (!message || chatLoading) return;

    const sessionToken = activeSessionRef.current;
    const currentHistory = [...history];
    const trimmedHistory = currentHistory.slice(-8).map((turn) => ({
      role: turn.role,
      text: turn.text,
    }));
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const userTurn: ChatTurn = {
      id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      role: 'user',
      text: message,
    };

    setHistory((prev) => [...prev, userTurn]);
    setPromptInput('');
    setChatError(null);
    setRetryPrompt(null);
    setStreamingReply('');
    setChatLoading(true);

    requestAnimationFrame(() => {
      threadEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    });

    let accumulated = '';
    try {
      const result = await streamAiTutorChat({
        model: selectedModel,
        systemInstruction: customInstruction,
        history: trimmedHistory,
        message,
        lang: language,
        responseLanguage: responseLangMode,
        signal: controller.signal,
        onChunk: (delta) => {
          if (activeSessionRef.current !== sessionToken) return;
          accumulated += delta;
          setStreamingReply(accumulated);
          threadEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
        },
      });
      if (activeSessionRef.current !== sessionToken) return;
      const finalReply = result.reply || accumulated;
      const modelTurn: ChatTurn = {
        id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: 'model',
        text: finalReply,
        model: result.model || selectedModel,
      };
      setHistory((prev) => [...prev, modelTurn]);
      setStreamingReply('');
      setTimeout(() => {
        threadEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      }, 40);
    } catch (err) {
      if (activeSessionRef.current !== sessionToken) return;
      const wasAbortedByUser = err instanceof DOMException && err.name === 'AbortError';
      if (accumulated.trim()) {
        setHistory((prev) => [
          ...prev,
          {
            id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            role: 'model',
            text: accumulated.trim(),
            model: selectedModel,
          },
        ]);
      } else {
        setHistory(currentHistory);
        setPromptInput(message);
      }
      setStreamingReply('');
      if (!wasAbortedByUser) {
        setRetryPrompt(message);
        setChatError(resolveLocalizedChatError(err, message, currentHistory));
      }
    } finally {
      if (activeSessionRef.current === sessionToken) {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        setChatLoading(false);
      }
    }
  };

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitChatPrompt(promptInput);
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (promptInput.trim() && !chatLoading) {
        void submitChatPrompt(promptInput);
      }
    }
  };

  const handleStopChat = () => {
    abortControllerRef.current?.abort();
  };

  const handleGenerateImage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!imgPrompt.trim() || imgLoading) return;

    setImgError(null);
    setImgLoading(true);
    try {
      const data = await apiFetch<{ imageUrl: string; caption?: string }>(
        '/api/ai/generate-image',
        {
          method: 'POST',
          body: JSON.stringify({
            prompt: imgPrompt,
            imageSize,
            aspectRatio,
          }),
        }
      );
      setGeneratedImages((prev) => [
        {
          id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          url: data.imageUrl,
          prompt: imgPrompt,
          size: imageSize,
          caption: data.caption,
        },
        ...prev,
      ]);
    } catch (err) {
      setImgError(err instanceof Error ? err.message : t.aiStudio.errorGeneric);
    } finally {
      setImgLoading(false);
    }
  };

  const activeModelOption =
    modelOptions.find((m) => m.id === selectedModel) || modelOptions[0];

  const renderTutorConfigControls = (variant: 'desktop' | 'modal') => {
    const isModal = variant === 'modal';
    const labelCls = isModal
      ? 'block text-xs font-semibold text-[#F5F1EB] mb-1.5'
      : 'block text-xs font-semibold text-[#1C1917] dark:text-[#F5F1EB] mb-1.5';
    const inputCls = isModal
      ? 'w-full rounded-xl border border-white/15 bg-[#241F1E] px-3.5 py-2.5 text-sm text-[#F5F1EB] focus:outline-none focus:border-[#E5B742] min-h-[44px]'
      : 'w-full rounded-xl border border-[#E6DFD5] dark:border-[#342E2D] bg-[#FAF8F5] dark:bg-[#241F1E] px-3.5 py-2.5 text-sm text-[#1C1917] dark:text-[#F5F1EB] focus:outline-none focus:border-[#6B1118] min-h-[44px]';

    return (
      <div className="space-y-4">
        <div>
          <label className={labelCls}>{t.aiStudio.responseLangLabel}</label>
          <div className="grid grid-cols-2 gap-2">
            {languageOptions.map((opt) => {
              const active = responseLangMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setResponseLangMode(opt.id)}
                  className={`rounded-xl border px-3 py-2 text-xs font-semibold transition-colors cursor-pointer min-h-[44px] text-center ${
                    active
                      ? isModal
                        ? 'border-[#E5B742] bg-[#6B1118] text-white'
                        : 'border-[#6B1118] bg-[#6B1118] text-white'
                      : isModal
                      ? 'border-white/15 bg-[#241F1E] text-[#D6CFC7] hover:border-white/30'
                      : 'border-[#E6DFD5] dark:border-[#342E2D] bg-[#FAF8F5] dark:bg-[#241F1E] text-[#57534E] dark:text-[#D6CFC7] hover:border-[#6B1118]/40'
                  }`}
                >
                  {opt.id === 'auto' ? opt.shortLabel : opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <label className={labelCls}>{t.aiStudio.modelLabel}</label>
          <select
            value={selectedModel}
            onChange={(e) => setSelectedModel(e.target.value)}
            className={inputCls}
          >
            {modelOptions.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={labelCls}>{t.aiStudio.rolePresetLabel}</label>
          <select
            value={selectedRoleId}
            onChange={(e) => handleRoleChange(e.target.value)}
            className={inputCls}
          >
            {tutorRoles.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={labelCls}>{t.aiStudio.systemInstructionLabel}</label>
          <textarea
            rows={4}
            value={customInstruction}
            onChange={(e) => {
              setIsCustomEdited(true);
              setCustomInstruction(e.target.value);
            }}
            className={`${inputCls} text-xs leading-relaxed min-h-[88px]`}
          />
        </div>

        {history.length > 0 && (
          <button
            type="button"
            onClick={handleStartNewSession}
            className={`w-full inline-flex items-center justify-center gap-2 rounded-xl border py-2.5 text-xs font-semibold cursor-pointer min-h-[44px] transition-colors ${
              isModal
                ? 'border-white/15 bg-[#241F1E] text-[#FCA5A5] hover:bg-[#3A161A]'
                : 'border-[#E6DFD5] dark:border-[#342E2D] text-[#57534E] dark:text-[#D6CFC7] hover:text-[#DC2626] hover:border-[#DC2626]/40'
            }`}
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>{t.aiStudio.clearHistory}</span>
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-5 sm:space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl sm:text-3xl font-bold text-[#1C1917] dark:text-[#F5F1EB]">
            {t.aiStudio.title}
          </h2>
          <p className="text-sm text-[#57534E] dark:text-[#B8B0A6] mt-1">{t.aiStudio.subtitle}</p>
        </div>

        <div className="flex items-center gap-1 p-1 rounded-xl bg-[#EFE9DF] dark:bg-[#241F1E] border border-[#E6DFD5] dark:border-[#342E2D]">
          <button
            type="button"
            onClick={() => setActiveTool('chat')}
            className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg transition-colors cursor-pointer min-h-[44px] ${
              activeTool === 'chat'
                ? 'bg-white dark:bg-[#6B1118] text-[#6B1118] dark:text-white shadow-xs'
                : 'text-[#57534E] dark:text-[#B8B0A6] hover:text-[#1C1917] dark:hover:text-white'
            }`}
          >
            <Bot className="w-4 h-4" />
            <span>{t.aiStudio.tutorChatTab}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTool('image')}
            className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg transition-colors cursor-pointer min-h-[44px] ${
              activeTool === 'image'
                ? 'bg-white dark:bg-[#6B1118] text-[#6B1118] dark:text-white shadow-xs'
                : 'text-[#57534E] dark:text-[#B8B0A6] hover:text-[#1C1917] dark:hover:text-white'
            }`}
          >
            <ImageIcon className="w-4 h-4" />
            <span>{t.aiStudio.diagramTab}</span>
          </button>
        </div>
      </div>

      {activeTool === 'chat' ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Desktop Tutor Configuration Panel */}
          <aside className="hidden lg:block lg:col-span-4 rounded-2xl bg-white dark:bg-[#1E1A19] border border-[#E6DFD5] dark:border-[#342E2D] p-5 h-fit">
            {renderTutorConfigControls('desktop')}
          </aside>

          {/* Scrollable Multi-Turn Thread */}
          <div className="lg:col-span-8 rounded-2xl bg-white dark:bg-[#1E1A19] border border-[#E6DFD5] dark:border-[#342E2D] shadow-sm flex flex-col h-[calc(100dvh-16rem)] min-h-[430px] max-h-[640px] lg:h-[620px] overflow-hidden">
            {/* Grade 9 Hub Dark Maroon Header */}
            <header className="px-3.5 sm:px-5 py-2.5 bg-gradient-to-r from-[#4E0B11] via-[#651018] to-[#3A070C] border-b border-white/15 flex items-center justify-between gap-2 text-white shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-black/25 border border-[#E5B742]/35 flex items-center justify-center shrink-0">
                  <Bot className="w-4 h-4 text-[#E5B742]" />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-bold text-white truncate">{t.aiStudio.threadTitle}</p>
                  <p className="text-[11px] text-[#FCE1E4]/85 truncate">
                    {chatLoading
                      ? streamingReply
                        ? t.aiStudio.streamingStatus
                        : t.aiStudio.thinking
                      : activeModelOption.shortLabel}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {/* Quick Reply Language Selector */}
                <label className="relative inline-flex items-center rounded-lg border border-white/20 bg-black/25 hover:bg-black/35 transition-colors min-h-[40px] px-2">
                  <Globe className="w-3.5 h-3.5 text-[#E5B742] shrink-0 me-1.5 pointer-events-none" />
                  <select
                    aria-label={t.aiStudio.responseLangLabel}
                    value={responseLangMode}
                    onChange={(e) => setResponseLangMode(e.target.value as AiResponseLanguageMode)}
                    className="bg-transparent text-xs font-semibold text-white focus:outline-none cursor-pointer pe-1"
                  >
                    {languageOptions.map((opt) => (
                      <option key={opt.id} value={opt.id} className="bg-[#1A1616] text-white">
                        {opt.id === 'auto' ? opt.shortLabel : opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                {history.length > 0 && (
                  <button
                    type="button"
                    onClick={handleStartNewSession}
                    title={t.aiStudio.clearHistory}
                    aria-label={t.aiStudio.clearHistory}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/20 bg-black/25 px-2.5 text-xs font-semibold text-white hover:bg-white/15 transition-colors cursor-pointer min-h-[40px] min-w-[40px]"
                  >
                    <Trash2 className="w-3.5 h-3.5 text-[#FCE1E4]" />
                    <span className="hidden sm:inline">{t.aiStudio.newSessionBtn}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setMobileSettingsOpen(true)}
                  aria-label={t.aiStudio.tutorSettingsBtn}
                  title={t.aiStudio.tutorSettingsBtn}
                  className="lg:hidden inline-flex items-center justify-center rounded-lg border border-white/20 bg-black/25 p-2 text-white hover:bg-white/15 transition-colors cursor-pointer min-h-[44px] min-w-[44px]"
                >
                  <SlidersHorizontal className="w-4 h-4 text-[#E5B742]" />
                </button>
              </div>
            </header>

            {/* Message Feed */}
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3.5 sm:p-5 space-y-4 bg-[#FAF8F5]/75 dark:bg-[#141110]">
              {history.length === 0 ? (
                <div className="min-h-full flex flex-col items-center justify-center text-center max-w-xl mx-auto py-3 space-y-4">
                  <div className="w-12 h-12 rounded-2xl bg-[#6B1118]/10 dark:bg-[#6B1118]/30 border border-[#6B1118]/20 dark:border-[#8E1C26]/50 flex items-center justify-center">
                    <Sparkles className="w-6 h-6 text-[#D9A62E]" />
                  </div>
                  <div className="space-y-1.5">
                    <p className="font-bold text-base sm:text-lg text-[#1C1917] dark:text-[#F5F1EB]">
                      {t.aiStudio.emptyTitle}
                    </p>
                    <p className="text-xs sm:text-sm text-[#57534E] dark:text-[#B8B0A6] leading-relaxed">
                      {t.aiStudio.emptyDesc}
                    </p>
                  </div>

                  <div className="w-full space-y-2 pt-1 text-start">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-[#6B1118] dark:text-[#E5B742] px-1">
                      {t.aiStudio.starterPromptsTitle}
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {t.aiStudio.starterPrompts.map((promptText, idx) => (
                        <button
                          key={idx}
                          type="button"
                          disabled={chatLoading}
                          onClick={() => void submitChatPrompt(promptText)}
                          dir={detectTextDirection(promptText, dir)}
                          className="text-start rounded-xl border border-[#E6DFD5] dark:border-[#342E2D] bg-white dark:bg-[#1E1A19] hover:border-[#6B1118] dark:hover:border-[#E5B742]/60 px-3.5 py-2.5 text-xs sm:text-[13px] font-medium text-[#1C1917] dark:text-[#EDE7DF] leading-snug transition-colors cursor-pointer min-h-[44px] disabled:opacity-50"
                        >
                          {promptText}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                history.map((turn) => {
                  const turnDir = detectTextDirection(turn.text, dir);
                  const isUser = turn.role === 'user';
                  const isCopied = copiedTurnId === turn.id;
                  return (
                    <div
                      key={turn.id}
                      className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}
                    >
                      <div
                        dir={turnDir}
                        className={`max-w-[90%] sm:max-w-[85%] rounded-2xl px-4 py-3 ${
                          isUser
                            ? 'bg-[#6B1118] text-white shadow-xs'
                            : 'bg-white dark:bg-[#1E1A19] border border-[#E6DFD5] dark:border-[#342E2D] text-[#1C1917] dark:text-[#EDE7DF] shadow-xs'
                        }`}
                      >
                        <AiMessageContent
                          text={turn.text}
                          fallbackDir={turnDir}
                          isUser={isUser}
                        />
                        {!isUser && (
                          <div className="mt-2.5 pt-2 border-t border-[#EFE9DF] dark:border-[#2E2927] flex items-center justify-between gap-3">
                            <span className="text-[11px] font-mono text-[#78716C] dark:text-[#9C948A] truncate">
                              {turn.model || activeModelOption.shortLabel}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleCopyTurn(turn)}
                              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-[#57534E] dark:text-[#B8B0A6] hover:bg-[#FAF8F5] dark:hover:bg-[#292423] hover:text-[#6B1118] dark:hover:text-[#E5B742] transition-colors cursor-pointer min-h-[30px]"
                            >
                              {isCopied ? (
                                <>
                                  <Check className="w-3.5 h-3.5 text-[#15803D] dark:text-[#4ADE80]" />
                                  <span>{t.aiStudio.copiedReply}</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3.5 h-3.5" />
                                  <span>{t.aiStudio.copyReply}</span>
                                </>
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}

              {chatLoading && (
                <div className="flex justify-start">
                  {streamingReply ? (
                    <div
                      dir={detectTextDirection(streamingReply, dir)}
                      className="max-w-[90%] sm:max-w-[85%] rounded-2xl bg-white dark:bg-[#1E1A19] border border-[#E6DFD5] dark:border-[#342E2D] px-4 py-3 text-[#1C1917] dark:text-[#EDE7DF] shadow-xs"
                    >
                      <AiMessageContent
                        text={streamingReply}
                        fallbackDir={detectTextDirection(streamingReply, dir)}
                        isStreaming
                      />
                    </div>
                  ) : (
                    <div className="w-full max-w-[85%] sm:max-w-sm rounded-2xl bg-white dark:bg-[#1E1A19] border border-[#E6DFD5] dark:border-[#342E2D] px-4 py-3.5 space-y-2.5 shadow-xs">
                      <div className="flex items-center gap-2.5 text-xs font-semibold text-[#6B1118] dark:text-[#E5B742]">
                        <span className="inline-flex items-center gap-1" aria-hidden="true">
                          <span className="w-1.5 h-1.5 rounded-full bg-[#6B1118] dark:bg-[#E5B742] animate-bounce [animation-delay:-0.25s]" />
                          <span className="w-1.5 h-1.5 rounded-full bg-[#D9A62E] animate-bounce [animation-delay:-0.12s]" />
                          <span className="w-1.5 h-1.5 rounded-full bg-[#6B1118] dark:bg-[#E5B742] animate-bounce" />
                        </span>
                        <span>{t.aiStudio.thinking}</span>
                      </div>
                      <div className="space-y-2 animate-pulse" aria-hidden="true">
                        <div className="h-2.5 w-11/12 rounded-full bg-[#EFE9DF] dark:bg-[#2E2927]" />
                        <div className="h-2.5 w-4/5 rounded-full bg-[#EFE9DF] dark:bg-[#2E2927]" />
                        <div className="h-2.5 w-2/3 rounded-full bg-[#EFE9DF] dark:bg-[#2E2927]" />
                      </div>
                    </div>
                  )}
                </div>
              )}
              <div ref={threadEndRef} />
            </div>

            {chatError && (
              <div
                role="alert"
                dir={detectTextDirection(chatError, dir)}
                className="px-4 py-2.5 bg-[#FEF2F2] dark:bg-[#2C1417] border-t border-[#DC2626]/30 text-xs text-[#991B1B] dark:text-[#FCA5A5] flex items-center justify-between gap-3 shrink-0"
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <AlertCircle className="w-4 h-4 shrink-0 text-[#DC2626] dark:text-[#F87171]" />
                  <span className="break-words">{chatError}</span>
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  {(retryPrompt || promptInput.trim()) && (
                    <button
                      type="button"
                      disabled={chatLoading}
                      onClick={() => void submitChatPrompt(retryPrompt || promptInput)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[#DC2626]/30 bg-white dark:bg-[#1C1415] px-2.5 py-1.5 text-xs font-semibold text-[#991B1B] dark:text-[#FCA5A5] hover:bg-[#FEE2E2] dark:hover:bg-[#3B191D] disabled:opacity-50 cursor-pointer min-h-[36px]"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>{t.aiStudio.retry}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setChatError(null);
                      setRetryPrompt(null);
                    }}
                    aria-label={t.aiStudio.dismissError}
                    className="inline-flex items-center justify-center p-1.5 rounded-md text-[#991B1B]/70 dark:text-[#FCA5A5]/70 hover:text-[#991B1B] dark:hover:text-[#FCA5A5] cursor-pointer shrink-0 min-h-[36px] min-w-[36px]"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}

            {/* Message Composer */}
            <form
              onSubmit={handleSendChat}
              className="p-3 sm:p-4 border-t border-[#E6DFD5] dark:border-[#342E2D] bg-white dark:bg-[#1E1A19] flex items-end gap-2 shrink-0"
            >
              <textarea
                ref={composerRef}
                rows={1}
                dir="auto"
                value={promptInput}
                onChange={(e) => setPromptInput(e.target.value)}
                onKeyDown={handleComposerKeyDown}
                placeholder={t.aiStudio.chatPlaceholder}
                className="flex-1 resize-none rounded-xl border border-[#E6DFD5] dark:border-[#342E2D] bg-[#FAF8F5] dark:bg-[#241F1E] px-3.5 py-2.5 text-sm text-[#1C1917] dark:text-[#F5F1EB] placeholder:text-[#78716C] focus:outline-none focus:border-[#6B1118] dark:focus:border-[#E5B742] min-h-[44px] max-h-28 leading-relaxed"
              />
              {chatLoading ? (
                <button
                  type="button"
                  onClick={handleStopChat}
                  className="inline-flex items-center justify-center gap-2 rounded-xl border border-[#6B1118]/30 bg-[#F9EFF0] dark:bg-[#2E191C] px-3.5 sm:px-4 py-2.5 text-sm font-semibold text-[#6B1118] dark:text-[#F2A7AE] hover:bg-[#F3DFE1] dark:hover:bg-[#3B2024] cursor-pointer min-h-[44px] min-w-[44px] shrink-0"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  <span className="hidden sm:inline">{t.aiStudio.stop}</span>
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!promptInput.trim()}
                  aria-label={t.aiStudio.send}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#6B1118] px-3.5 sm:px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] disabled:opacity-50 cursor-pointer min-h-[44px] min-w-[44px] shrink-0"
                >
                  <Send className="w-4 h-4 text-[#E5B742]" />
                  <span className="hidden sm:inline">{t.aiStudio.send}</span>
                </button>
              )}
            </form>
          </div>
        </div>
      ) : (
        /* High-Quality Educational Diagram & Image Generator */
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form
            onSubmit={handleGenerateImage}
            className="lg:col-span-5 rounded-2xl bg-white dark:bg-[#1E1A19] border border-[#E6DFD5] dark:border-[#342E2D] p-5 sm:p-6 space-y-5 h-fit"
          >
            <div>
              <h3 className="text-lg font-bold text-[#1C1917] dark:text-[#F5F1EB]">
                {t.aiStudio.diagramTitle}
              </h3>
              <p className="text-xs text-[#57534E] dark:text-[#B8B0A6] mt-1">
                {t.aiStudio.diagramSub}
              </p>
            </div>

            {imgError && (
              <div className="rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2] dark:bg-[#2C1417] px-3.5 py-2.5 text-xs text-[#991B1B] dark:text-[#FCA5A5]">
                {imgError}
              </div>
            )}

            <div>
              <label className="block text-xs font-semibold text-[#1C1917] dark:text-[#F5F1EB] mb-1.5">
                {t.aiStudio.diagramPromptLabel}
              </label>
              <textarea
                rows={4}
                required
                dir="auto"
                value={imgPrompt}
                onChange={(e) => setImgPrompt(e.target.value)}
                placeholder={t.aiStudio.diagramPlaceholder}
                className="w-full rounded-xl border border-[#E6DFD5] dark:border-[#342E2D] bg-[#FAF8F5] dark:bg-[#241F1E] p-3.5 text-sm text-[#1C1917] dark:text-[#F5F1EB] focus:outline-none focus:border-[#6B1118]"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-[#1C1917] dark:text-[#F5F1EB] mb-1.5">
                {t.aiStudio.resolutionLabel}
              </label>
              <div className="grid grid-cols-3 gap-2">
                {(['1K', '2K', '4K'] as const).map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => setImageSize(sz)}
                    className={`rounded-xl border py-2.5 text-sm font-bold transition-colors cursor-pointer min-h-[44px] ${
                      imageSize === sz
                        ? 'border-[#6B1118] bg-[#6B1118] text-white'
                        : 'border-[#E6DFD5] dark:border-[#342E2D] bg-[#FAF8F5] dark:bg-[#241F1E] text-[#1C1917] dark:text-[#EDE7DF] hover:border-[#6B1118]/40'
                    }`}
                  >
                    {sz}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-[#1C1917] dark:text-[#F5F1EB] mb-1.5">
                {t.aiStudio.aspectRatioLabel}
              </label>
              <div className="grid grid-cols-4 gap-2">
                {(['1:1', '16:9', '4:3', '3:4'] as const).map((ar) => (
                  <button
                    key={ar}
                    type="button"
                    onClick={() => setAspectRatio(ar)}
                    className={`rounded-xl border py-2 text-xs font-semibold transition-colors cursor-pointer min-h-[44px] ${
                      aspectRatio === ar
                        ? 'border-[#6B1118] bg-[#F9EFF0] dark:bg-[#3A161A] text-[#6B1118] dark:text-[#FCE1E4]'
                        : 'border-[#E6DFD5] dark:border-[#342E2D] bg-[#FAF8F5] dark:bg-[#241F1E] text-[#57534E] dark:text-[#B8B0A6]'
                    }`}
                  >
                    {ar}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="submit"
              disabled={imgLoading}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-[#6B1118] py-3 text-sm font-semibold text-white hover:bg-[#530D12] disabled:opacity-60 cursor-pointer min-h-[46px]"
            >
              <Sparkles className="w-4 h-4 text-[#E5B742]" />
              <span>
                {imgLoading
                  ? formatMsg(t.aiStudio.generatingBtn, { size: imageSize })
                  : formatMsg(t.aiStudio.generateBtn, { size: imageSize })}
              </span>
            </button>
          </form>

          <div className="lg:col-span-7 space-y-4">
            {generatedImages.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#1E1A19] border border-[#E6DFD5] dark:border-[#342E2D] p-12 text-center space-y-2">
                <ImageIcon className="w-10 h-10 text-[#D9A62E] mx-auto" />
                <p className="text-base font-semibold text-[#1C1917] dark:text-[#F5F1EB]">
                  {t.aiStudio.noVisualsTitle}
                </p>
                <p className="text-sm text-[#57534E] dark:text-[#B8B0A6]">
                  {t.aiStudio.noVisualsDesc}
                </p>
              </div>
            ) : (
              generatedImages.map((img, idx) => (
                <div
                  key={img.id}
                  className="rounded-2xl bg-white dark:bg-[#1E1A19] border border-[#E6DFD5] dark:border-[#342E2D] p-4 space-y-3"
                >
                  <button
                    type="button"
                    onClick={() => setActiveDiagramIndex(idx)}
                    aria-label={t.aiStudio.tapToZoom}
                    className="group relative block w-full rounded-xl border border-[#E6DFD5] dark:border-[#342E2D] bg-[#FAF8F5] overflow-hidden cursor-zoom-in"
                  >
                    <img
                      src={img.url}
                      alt={img.prompt}
                      referrerPolicy="no-referrer"
                      className="w-full object-contain max-h-[520px] mx-auto"
                    />
                    <span className="absolute bottom-2.5 end-2.5 inline-flex items-center gap-1.5 rounded-lg bg-[#1C1917]/80 px-2.5 py-1.5 text-[11px] font-semibold text-white shadow-md">
                      <Maximize2 className="w-3.5 h-3.5 text-[#E5B742]" />
                      <span>{t.aiStudio.tapToZoom}</span>
                    </span>
                  </button>
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <p className="text-xs text-[#57534E] dark:text-[#B8B0A6] flex-1">
                        <strong className="text-[#6B1118] dark:text-[#E5B742]">{img.size}</strong> ·{' '}
                        {img.prompt}
                      </p>
                      <a
                        href={img.url}
                        download={`grade9hub-diagram-${img.size}.${img.url.startsWith('data:image/svg+xml') ? 'svg' : 'png'}`}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#E6DFD5] dark:border-[#342E2D] px-3 py-1.5 text-xs font-semibold text-[#6B1118] dark:text-[#FCE1E4] hover:border-[#6B1118] min-h-[38px]"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>{t.aiStudio.download}</span>
                      </a>
                    </div>
                    {img.caption && (
                      <p className="text-xs text-[#57534E] dark:text-[#B8B0A6] bg-[#FAF8F5] dark:bg-[#241F1E] border border-[#E6DFD5] dark:border-[#342E2D] rounded-lg px-3 py-2">
                        {img.caption}
                      </p>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* Mobile Tutor Settings & Language Modal */}
      {mobileSettingsOpen && (
        <PreviewPortal>
          <div
            dir={dir}
            className="fixed inset-0 z-[9999] h-dvh max-h-dvh w-full max-w-full overflow-hidden flex items-center justify-center bg-[#0D0809]/80 backdrop-blur-sm p-3 sm:p-5 pb-[max(0.75rem,env(safe-area-inset-bottom))] overscroll-contain g9-animate-fade-in"
            onClick={() => setMobileSettingsOpen(false)}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="ai-tutor-settings-title"
              onClick={(e) => e.stopPropagation()}
              className="w-full sm:max-w-md max-h-[86dvh] flex flex-col rounded-2xl bg-[#1A1616] border border-[#6B1118]/65 shadow-[0_24px_64px_rgba(0,0,0,0.68)] overflow-hidden text-[#F5F1EB] g9-animate-modal-pop"
            >
              <header className="sticky top-0 z-20 shrink-0 bg-gradient-to-r from-[#4E0B11] via-[#651018] to-[#3A070C] border-b border-white/15 px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-9 h-9 rounded-xl bg-black/25 border border-[#E5B742]/35 flex items-center justify-center shrink-0">
                    <SlidersHorizontal className="w-4 h-4 text-[#E5B742]" />
                  </div>
                  <h3 id="ai-tutor-settings-title" className="text-sm sm:text-base font-bold text-white truncate">
                    {t.aiStudio.tutorSettingsTitle}
                  </h3>
                </div>

                <button
                  type="button"
                  onClick={() => setMobileSettingsOpen(false)}
                  aria-label={t.aiStudio.closeSettings}
                  title={t.aiStudio.closeSettings}
                  className="inline-flex items-center justify-center w-11 h-11 min-w-[44px] min-h-[44px] rounded-full border border-white/25 bg-black/25 text-white hover:bg-white/15 hover:border-[#E5B742]/70 active:bg-white/25 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5B742]"
                >
                  <X className="w-5 h-5" />
                </button>
              </header>

              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-5 bg-[#1A1616]">
                {renderTutorConfigControls('modal')}
              </div>
            </div>
          </div>
        </PreviewPortal>
      )}

      {/* Full-Screen Diagram Zoom Modal */}
      {activeDiagramIndex !== null && diagramViewerImages[activeDiagramIndex] && (
        <PreviewErrorBoundary
          resetKey={diagramViewerImages[activeDiagramIndex].url}
          fallback={
            <ImageViewerShellFallback
              url={diagramViewerImages[activeDiagramIndex].url}
              downloadHref={diagramViewerImages[activeDiagramIndex].url}
              title={diagramViewerImages[activeDiagramIndex].title}
              fileName={diagramViewerImages[activeDiagramIndex].fileName}
              closeLabel={t.chapterSectionQa.closeZoomBtn}
              downloadLabel={t.aiStudio.download}
              dir={dir}
              onClose={() => setActiveDiagramIndex(null)}
            />
          }
        >
          <Suspense
            fallback={
              <PreviewLoadingOverlay
                title={diagramViewerImages[activeDiagramIndex].title}
                loadingText={t.aiStudio.diagramTitle}
                closeLabel={t.chapterSectionQa.closeZoomBtn}
                dir={dir}
                onClose={() => setActiveDiagramIndex(null)}
              />
            }
          >
            <ChapterQaImageViewerModal
              images={diagramViewerImages}
              initialIndex={activeDiagramIndex}
              onClose={() => setActiveDiagramIndex(null)}
            />
          </Suspense>
        </PreviewErrorBoundary>
      )}
    </div>
  );
};
