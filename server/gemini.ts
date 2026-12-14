import { GoogleGenAI, GenerateContentResponse, ThinkingLevel, Type } from '@google/genai';
import sharp from 'sharp';

import {
  detectPromptLanguage,
  type AiResponseLanguageMode,
} from '../src/lib/aiLanguage.ts';

function getClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in environment secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export type TutorModelId = 'gemini-3.5-flash-lite' | 'gemini-4-hydrogen';

const DEFAULT_TUTOR_MODEL: TutorModelId = 'gemini-3.5-flash-lite';

function normalizeTutorModel(rawModel: string): TutorModelId {
  const trimmed = String(rawModel || '').trim();
  if (trimmed === 'gemini-4-hydrogen') return 'gemini-4-hydrogen';
  if (trimmed === 'gemini-3.5-flash-lite') return 'gemini-3.5-flash-lite';
  // Gracefully map legacy 'gemini-3.1-flash-lite' or unknown aliases to fast flash-lite
  return DEFAULT_TUTOR_MODEL;
}

export interface ChatHistoryTurn {
  role: 'user' | 'model';
  text: string;
}

function formatGeminiError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err || 'Gemini API request failed.');
  let extracted = raw;
  try {
    const jsonStart = raw.indexOf('{');
    if (jsonStart !== -1) {
      const parsed = JSON.parse(raw.slice(jsonStart)) as {
        error?: { code?: number; message?: string; status?: string };
      };
      if (parsed?.error?.message) {
        extracted = parsed.error.message;
      }
    }
  } catch {
    // keep raw string
  }

  if (raw.includes('GEMINI_API_KEY')) {
    return new Error(
      'GEMINI_API_KEY is not configured. Please check Settings > Secrets to use Science AI Studio.'
    );
  }
  if (
    raw.toLowerCase().includes('timed out') ||
    raw.toLowerCase().includes('timeout') ||
    (err instanceof DOMException && err.name === 'AbortError')
  ) {
    return new Error(
      'The AI response timed out. Please try again or switch to Gemini 3.5 Flash Lite.'
    );
  }
  if (raw.includes('404') || raw.includes('NOT_FOUND')) {
    return new Error(
      `The selected AI model is temporarily unavailable (${extracted}). Please try again.`
    );
  }
  if (raw.includes('403') || raw.includes('PERMISSION_DENIED') || raw.includes('API_KEY_INVALID')) {
    return new Error(
      'The Gemini API key does not have permission for this model. Please verify Settings > Secrets.'
    );
  }
  if (raw.includes('429') || raw.includes('RESOURCE_EXHAUSTED') || raw.includes('quota')) {
    return new Error(
      'Gemini API rate limit or quota reached. Please wait a moment and try again.'
    );
  }
  if (
    raw.includes('503') ||
    raw.includes('UNAVAILABLE') ||
    raw.toLowerCase().includes('high demand') ||
    raw.toLowerCase().includes('overloaded')
  ) {
    return new Error(
      'The AI service is temporarily experiencing high demand. Please try again in a moment.'
    );
  }
  return new Error(extracted);
}

export function getGeminiErrorStatus(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err || '');
  if (msg.includes('GEMINI_API_KEY')) return 503;
  if (
    msg.includes('high demand') ||
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    msg.toLowerCase().includes('overloaded')
  ) {
    return 503;
  }
  if (msg.toLowerCase().includes('timed out') || msg.toLowerCase().includes('timeout')) return 504;
  if (
    msg.includes('permission') ||
    msg.includes('403') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('API_KEY_INVALID')
  ) {
    return 403;
  }
  if (
    msg.includes('rate limit') ||
    msg.includes('quota') ||
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED')
  ) {
    return 429;
  }
  if (msg.includes('temporarily unavailable') || msg.includes('404') || msg.includes('NOT_FOUND')) {
    return 404;
  }
  return 500;
}

function isTransientGeminiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    msg.includes('500') ||
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    msg.toLowerCase().includes('high demand') ||
    msg.toLowerCase().includes('overloaded') ||
    msg.includes('ECONNRESET') ||
    msg.includes('fetch failed')
  );
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isTransientGeminiError(err)) throw err;
    await new Promise((resolve) => setTimeout(resolve, 400));
    return await fn();
  }
}

const MAX_HISTORY_TURNS = 8;
const MAX_HISTORY_TURN_CHARS = 700;
const MAX_SYSTEM_INSTRUCTION_CHARS = 800;
const MAX_MESSAGE_CHARS = 2400;
const UPSTREAM_FAST_TIMEOUT_MS = 15000;
const UPSTREAM_HYDROGEN_TIMEOUT_MS = 22000;

const TUTOR_PEDAGOGY_RULE = [
  'You are the Grade 9 Hub Science Tutor helping Grade 9 students with science concepts, Exercises, Section Reviews, Chapter Reviews, and exam preparation.',
  'Format responses cleanly for mobile readability using short headings, bullet points, and step-by-step problem solving (Given -> Formula -> Substitution -> Final Answer with units).',
  'Always write formulas cleanly inside backticks (e.g. `W = F × d`, `P = W / Δt`, `KE = ½ m v²`) instead of raw LaTeX `$` or `$$` syntax, and keep standard Latin SI units (N, kg, m, s, m/s, m/s², J, W, Hz, Pa, °C, K, A, V, Ω) and digits 0-9 inside calculations.',
  'Keep conceptual explanations focused and concise (~120-240 words) unless the student asks for deeper detail or multi-step exercises.',
].join(' ');

function buildLanguageDirective(
  message: string,
  history: ChatHistoryTurn[],
  responseLanguage: AiResponseLanguageMode
): string {
  if (responseLanguage === 'ku') {
    return 'LANGUAGE RULE: Reply strictly in natural, fluent Central Kurdish (Sorani / کوردیی ناوەندی) using ONLY proper Sorani Arabic-script letters (ڕ، ڵ، ۆ، ێ، ە، ک، گ، چ، پ، ژ، ڤ) and accurate Sorani spelling (e.g., فیزیا، وزەی جووڵە، وزەی ماتە، ئیش، توانا، هێز). Never use non-Kurdish scripts (such as Hebrew/Persian characters). Keep only mathematical formulas and SI units in Latin characters.';
  }
  if (responseLanguage === 'en') {
    return 'LANGUAGE RULE: Reply strictly in clear, structured academic English.';
  }
  if (responseLanguage === 'ar') {
    return 'LANGUAGE RULE: Reply strictly in clear, natural Modern Standard Arabic (العربية الفصحى). Keep mathematical formulas and SI units in Latin characters.';
  }

  const detected = detectPromptLanguage(message, history);
  if (detected.explicitTarget) {
    return `LANGUAGE RULE: The student explicitly asked to reply in ${detected.explicitTarget}. Follow that request and write the full explanation naturally in ${detected.explicitTarget} using clean, accurate orthography (never mixing unrelated scripts).`;
  }
  if (detected.language === 'ku') {
    return 'LANGUAGE RULE: The student wrote in Central Kurdish (Sorani). Reply ONLY in natural, clear Central Kurdish (Sorani / کوردیی ناوەندی) using ONLY proper Sorani Arabic-script letters (ڕ، ڵ، ۆ، ێ، ە، ک، گ، چ، پ، ژ، ڤ) and accurate terms (فیزیا، وزەی جووڵە، وزەی ماتە، ئیش، توانا، هێز). Do NOT answer in Arabic, Persian, Hebrew, or English sentences (use English only inside backticked equations/SI units or optional key term in parentheses).';
  }
  if (detected.language === 'ar') {
    return 'LANGUAGE RULE: The student wrote in Arabic. Reply ONLY in clear, fluent Modern Standard Arabic. Keep equations and SI units in Latin characters.';
  }
  if (detected.language === 'en') {
    return 'LANGUAGE RULE: The student wrote in English. Reply ONLY in clear, structured academic English.';
  }
  return 'LANGUAGE RULE: Automatically detect the exact language of the student’s latest message and reply ONLY in that exact same language (unless they explicitly ask to translate or answer in another language).';
}

function buildTutorChatConfig(
  selectedModel: TutorModelId,
  systemInstruction: string,
  abortSignal?: AbortSignal
) {
  if (selectedModel === 'gemini-3.5-flash-lite') {
    return {
      systemInstruction,
      thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
      ...(abortSignal ? { abortSignal } : {}),
    };
  }
  return {
    systemInstruction,
    thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    ...(abortSignal ? { abortSignal } : {}),
  };
}

function normalizeResponseLanguage(raw?: string): AiResponseLanguageMode {
  if (raw === 'ku' || raw === 'en' || raw === 'ar' || raw === 'auto') {
    return raw;
  }
  return 'auto';
}

function prepareChatContext(params: {
  model: string;
  systemInstruction: string;
  history: ChatHistoryTurn[];
  message: string;
  responseLanguage?: string;
}) {
  const selectedModel = normalizeTutorModel(params.model);
  const responseLanguage = normalizeResponseLanguage(params.responseLanguage);

  const recentSlice = Array.isArray(params.history)
    ? params.history.slice(-MAX_HISTORY_TURNS)
    : [];

  // Ensure history alternates user -> model cleanly and never ends with a dangling user turn
  const cleanTurns: ChatHistoryTurn[] = [];
  for (const turn of recentSlice) {
    const rawText = String(turn?.text || '').trim();
    const text =
      rawText.length > MAX_HISTORY_TURN_CHARS
        ? `${rawText.slice(0, MAX_HISTORY_TURN_CHARS)}…`
        : rawText;
    const role = turn?.role === 'model' ? 'model' : 'user';
    if (!text) continue;
    if (cleanTurns.length === 0 && role !== 'user') continue;
    const prev = cleanTurns[cleanTurns.length - 1];
    if (prev && prev.role === role) {
      prev.text = `${prev.text}\n${text}`;
    } else {
      cleanTurns.push({ role, text });
    }
  }
  if (cleanTurns.length > 0 && cleanTurns[cleanTurns.length - 1].role === 'user') {
    cleanTurns.pop();
  }

  const formattedHistory = cleanTurns.map((turn) => ({
    role: turn.role,
    parts: [{ text: turn.text }],
  }));

  const trimmedInstruction = String(params.systemInstruction || '')
    .trim()
    .slice(0, MAX_SYSTEM_INSTRUCTION_CHARS);
  const languageDirective = buildLanguageDirective(
    params.message,
    cleanTurns,
    responseLanguage
  );

  const combinedSystemInstruction = [
    languageDirective,
    TUTOR_PEDAGOGY_RULE,
    trimmedInstruction ? `Additional tutor focus: ${trimmedInstruction}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    selectedModel,
    formattedHistory,
    combinedSystemInstruction,
  };
}

export async function runTutorChat(params: {
  model: string;
  systemInstruction: string;
  history: ChatHistoryTurn[];
  message: string;
  responseLanguage?: string;
  signal?: AbortSignal;
}): Promise<{ reply: string; model: TutorModelId }> {
  const message = String(params.message || '').trim().slice(0, MAX_MESSAGE_CHARS);
  const { selectedModel, formattedHistory, combinedSystemInstruction } = prepareChatContext({
    ...params,
    message,
  });

  const executeWithModel = async (
    targetModel: TutorModelId
  ): Promise<{ reply: string; model: TutorModelId }> => {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutMs =
      targetModel === 'gemini-4-hydrogen'
        ? UPSTREAM_HYDROGEN_TIMEOUT_MS
        : UPSTREAM_FAST_TIMEOUT_MS;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = () => controller.abort();
    params.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const ai = getClient();
      const response: GenerateContentResponse = await withRetry(async () => {
        const chat = ai.chats.create({
          model: targetModel,
          config: buildTutorChatConfig(targetModel, combinedSystemInstruction, controller.signal),
          history: formattedHistory,
        });

        return await chat.sendMessage({
          message,
          config: { abortSignal: controller.signal },
        });
      });

      return {
        reply: response.text?.trim() || 'I could not generate a response for that question.',
        model: targetModel,
      };
    } catch (err) {
      if (timedOut) {
        throw new Error(
          'The AI response timed out. Please try again or switch to Gemini 3.5 Flash Lite.'
        );
      }
      throw err;
    } finally {
      clearTimeout(timeoutTimer);
      params.signal?.removeEventListener('abort', onExternalAbort);
    }
  };

  try {
    return await executeWithModel(selectedModel);
  } catch (err) {
    if (selectedModel !== DEFAULT_TUTOR_MODEL && !params.signal?.aborted) {
      try {
        return await executeWithModel(DEFAULT_TUTOR_MODEL);
      } catch (fallbackErr) {
        throw formatGeminiError(fallbackErr);
      }
    }
    throw formatGeminiError(err);
  }
}

export async function* runTutorChatStream(params: {
  model: string;
  systemInstruction: string;
  history: ChatHistoryTurn[];
  message: string;
  responseLanguage?: string;
  signal?: AbortSignal;
}): AsyncGenerator<{ chunk?: string; model: TutorModelId }> {
  const message = String(params.message || '').trim().slice(0, MAX_MESSAGE_CHARS);
  const { selectedModel, formattedHistory, combinedSystemInstruction } = prepareChatContext({
    ...params,
    message,
  });

  async function* streamWithModel(
    targetModel: TutorModelId
  ): AsyncGenerator<{ chunk?: string; model: TutorModelId }> {
    const controller = new AbortController();
    let timedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const timeoutMs =
      targetModel === 'gemini-4-hydrogen'
        ? UPSTREAM_HYDROGEN_TIMEOUT_MS
        : UPSTREAM_FAST_TIMEOUT_MS;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    };
    const onExternalAbort = () => controller.abort();
    params.signal?.addEventListener('abort', onExternalAbort, { once: true });
    resetIdleTimer();

    try {
      const ai = getClient();
      const chat = ai.chats.create({
        model: targetModel,
        config: buildTutorChatConfig(targetModel, combinedSystemInstruction, controller.signal),
        history: formattedHistory,
      });

      const streamResponse = await chat.sendMessageStream({
        message,
        config: { abortSignal: controller.signal },
      });

      for await (const chunk of streamResponse) {
        if (params.signal?.aborted) break;
        resetIdleTimer();
        const c = chunk as GenerateContentResponse;
        if (c.text) {
          yield { chunk: c.text, model: targetModel };
        }
      }
      if (timedOut) {
        throw new Error(
          'The AI response timed out. Please try again or switch to Gemini 3.5 Flash Lite.'
        );
      }
    } catch (err) {
      if (timedOut) {
        throw new Error(
          'The AI response timed out. Please try again or switch to Gemini 3.5 Flash Lite.'
        );
      }
      throw err;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      params.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  let emittedAnyChunk = false;
  try {
    for await (const part of streamWithModel(selectedModel)) {
      if (part.chunk) emittedAnyChunk = true;
      yield part;
    }
  } catch (err) {
    if (!emittedAnyChunk && !params.signal?.aborted) {
      // Quick retry on transient 503/high-demand spikes before falling back
      if (isTransientGeminiError(err)) {
        for (const delayMs of [350, 750]) {
          if (params.signal?.aborted) break;
          try {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            for await (const part of streamWithModel(selectedModel)) {
              if (part.chunk) emittedAnyChunk = true;
              yield part;
            }
            return;
          } catch (retryErr) {
            if (emittedAnyChunk || !isTransientGeminiError(retryErr)) {
              break;
            }
          }
        }
      }

      if (selectedModel !== DEFAULT_TUTOR_MODEL) {
        try {
          for await (const part of streamWithModel(DEFAULT_TUTOR_MODEL)) {
            yield part;
          }
          return;
        } catch (fallbackErr) {
          throw formatGeminiError(fallbackErr);
        }
      }
    }
    throw formatGeminiError(err);
  }
}

export type ImageSizeOption = '1K' | '2K' | '4K';
export type AspectRatioOption = '1:1' | '16:9' | '4:3' | '3:4' | '9:16';

function getDiagramDimensions(size: ImageSizeOption, ratio: AspectRatioOption): {
  vw: number;
  vh: number;
  outWidth: number;
  outHeight: number;
} {
  const baseLongSide = size === '4K' ? 3840 : size === '2K' ? 2048 : 1024;
  const aspectMap: Record<AspectRatioOption, [number, number]> = {
    '1:1': [1, 1],
    '16:9': [16, 9],
    '4:3': [4, 3],
    '3:4': [3, 4],
    '9:16': [9, 16],
  };
  const [rw, rh] = aspectMap[ratio];
  const outWidth = rw >= rh ? baseLongSide : Math.round((baseLongSide * rw) / rh);
  const outHeight = rh >= rw ? baseLongSide : Math.round((baseLongSide * rh) / rw);

  const vw = 1200;
  const vh = Math.round((vw * rh) / rw);
  return { vw, vh, outWidth, outHeight };
}

function sanitizeSvg(rawSvg: string, vw: number, vh: number): string {
  let svg = rawSvg.trim();
  const start = svg.indexOf('<svg');
  const end = svg.lastIndexOf('</svg>');
  if (start === -1 || end === -1) {
    throw new Error('Could not build a valid SVG diagram.');
  }
  svg = svg.slice(start, end + 6);

  // Strip dangerous or unsupported elements/attributes
  svg = svg
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(['"])[\s\S]*?\1/gi, '')
    .replace(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/g, '&amp;');

  if (!/xmlns\s*=/.test(svg)) {
    svg = svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (!/viewBox\s*=/.test(svg)) {
    svg = svg.replace('<svg', `<svg viewBox="0 0 ${vw} ${vh}"`);
  }
  svg = svg.replace(/<svg([^>]*)>/, (_match, attrs: string) => {
    const cleaned = attrs
      .replace(/\swidth\s*=\s*(['"])[^'"]*\1/i, '')
      .replace(/\sheight\s*=\s*(['"])[^'"]*\1/i, '');
    return `<svg${cleaned} width="${vw}" height="${vh}">`;
  });

  return svg;
}

export async function generateStudyImage(params: {
  prompt: string;
  imageSize: string;
  aspectRatio: string;
}): Promise<{ imageUrl: string; caption?: string }> {
  const allowedSizes = new Set<ImageSizeOption>(['1K', '2K', '4K']);
  const allowedRatios = new Set<AspectRatioOption>(['1:1', '16:9', '4:3', '3:4', '9:16']);

  const imageSize: ImageSizeOption = allowedSizes.has(params.imageSize as ImageSizeOption)
    ? (params.imageSize as ImageSizeOption)
    : '1K';
  const aspectRatio: AspectRatioOption = allowedRatios.has(params.aspectRatio as AspectRatioOption)
    ? (params.aspectRatio as AspectRatioOption)
    : '1:1';

  const { vw, vh, outWidth, outHeight } = getDiagramDimensions(imageSize, aspectRatio);

  try {
    const ai = getClient();

    const response = await withRetry(async () =>
      ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Create a clean, textbook-quality Grade 9 Science educational diagram as an SVG for the following request:
"${params.prompt}"

Requirements:
1. Root element must be <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${vw} ${vh}" width="${vw}" height="${vh}">.
2. Fill the entire background with a solid crisp light canvas (<rect width="${vw}" height="${vh}" fill="#FAF8F5"/>) and a subtle framing border.
3. Include a clear bold title at the top, well-proportioned vector geometry (shapes, light rays, forces, arrows, circuits, apparatus, scales, formulas, etc.), distinct scientific color coding, and readable callout labels with leader lines.
4. Use ONLY safe standard SVG primitives (<rect>, <circle>, <ellipse>, <line>, <polyline>, <polygon>, <path>, <text>, <tspan>, <g>, <defs>, <marker>, <linearGradient>, <stop>) and font-family="Arial, Helvetica, sans-serif". Do NOT use <foreignObject>, <image>, or <script>.
5. Keep all elements and text strictly inside margins (x between 40 and ${vw - 40}, y between 40 and ${vh - 40}) with zero overlapping text.
6. Also return a short 1-2 sentence educational caption summarizing the science concept shown.`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              svg: {
                type: Type.STRING,
                description: `Complete standalone SVG markup starting with <svg and ending with </svg> using viewBox="0 0 ${vw} ${vh}".`,
              },
              caption: {
                type: Type.STRING,
                description: 'Brief 1-2 sentence scientific caption explaining the diagram.',
              },
            },
            required: ['svg', 'caption'],
          },
        },
      })
    );

    const parsed = JSON.parse((response.text || '{}').trim()) as {
      svg?: string;
      caption?: string;
    };

    if (!parsed.svg) {
      throw new Error('The AI diagram generator did not return a valid diagram. Try refining your prompt.');
    }

    const cleanSvg = sanitizeSvg(parsed.svg, vw, vh);
    let imageUrl: string;
    try {
      const pngBuffer = await sharp(Buffer.from(cleanSvg, 'utf8'), {
        density: Math.max(72, Math.round((72 * outWidth) / vw)),
      })
        .resize(outWidth, outHeight, { fit: 'fill' })
        .png({ compressionLevel: 8 })
        .toBuffer();
      imageUrl = `data:image/png;base64,${pngBuffer.toString('base64')}`;
    } catch {
      imageUrl = `data:image/svg+xml;base64,${Buffer.from(cleanSvg, 'utf8').toString('base64')}`;
    }

    return {
      imageUrl,
      caption: parsed.caption?.trim() || undefined,
    };
  } catch (err) {
    throw formatGeminiError(err);
  }
}

