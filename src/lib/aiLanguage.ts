export type AiResponseLanguageMode = 'auto' | 'ku' | 'en' | 'ar';
export type DetectedPromptLanguage = 'ku' | 'ar' | 'en' | 'other';

export interface PromptLanguageDetection {
  language: DetectedPromptLanguage;
  explicitTarget: string | null;
  direction: 'rtl' | 'ltr';
}

const RTL_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const RTL_CHAR_GLOBAL_RE =
  /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LATIN_CHAR_GLOBAL_RE = /[A-Za-z]/g;

// Sorani-specific letters (excluding shared Arabic letters) + high-frequency Sorani words
const SORANI_CHAR_RE = /[پچژڤگڵڕۆێە]/g;
const SORANI_WORD_RE =
  /(?:^|\s)(?:چییە|چین|چۆن|بۆچی|کەی|کوێ|چەند|تکایە|بەش|بەشی|وانە|زانست|پۆلی|وەڵام|پرسیار|وزە|هێز|ئیش|توانا|جووڵە|خێرایی|گەرمی|ڕووناکی|کارەبا|تاقیکردنەوە|ڕوون|نموونە|یاسا|هاوکێشە|بکەرەوە|چاپتەر|سێکشن|ئێکسەرسایس|دەربارەی|بۆم|لەسەر|هی|ئەم|ئەو|وەک|هەیە|نییە)(?=$|\s|[؟?!.,،:])/g;

// Arabic-distinctive letters + high-frequency Arabic academic words
const ARABIC_ONLY_CHAR_RE = /[ثذضصطظةأإؤءىك]/g;
const ARABIC_WORD_RE =
  /(?:^|\s)(?:ما هو|ما هي|كيف|لماذا|اشرح|وضح|أعطني|مسألة|قانون|معادلة|الطاقة|الشغل|القوة|القدرة|الحركة|السرعة|الحرارة|الضوء|الكهرباء|الصف|الفصل|تمرين|مثال|سؤال|جواب|اختبار|امتحان|عن)(?=$|\s|[؟?!.,،:])/g;

const ENGLISH_HINT_WORD_RE =
  /\b(?:what|why|how|when|where|which|explain|solve|calculate|find|give|define|compare|difference|chapter|section|review|exercise|example|work|power|energy|force|speed|velocity|heat|temperature|light|wave|circuit|grade|science|help|please|is|are|the|in|of|for|with|and|to)\b/gi;

const NON_ENGLISH_LATIN_CHAR_RE = /[ğşışçöüâêîûñáéíóúàèìòùäëïÿß]/i;

export function detectTextDirection(
  text: string,
  fallback: 'rtl' | 'ltr' = 'ltr'
): 'rtl' | 'ltr' {
  const rtlCount = text.match(RTL_CHAR_GLOBAL_RE)?.length ?? 0;
  const latinCount = text.match(LATIN_CHAR_GLOBAL_RE)?.length ?? 0;
  if (rtlCount === 0 && latinCount === 0) return fallback;
  if (rtlCount > 0 && latinCount === 0) return 'rtl';
  if (latinCount > 0 && rtlCount === 0) return 'ltr';

  for (const ch of text) {
    if (RTL_CHAR_RE.test(ch)) return 'rtl';
    if (/[A-Za-z]/.test(ch)) {
      return rtlCount >= latinCount ? 'rtl' : 'ltr';
    }
  }
  return fallback;
}

function detectExplicitLanguageRequest(prompt: string): {
  targetLabel: string;
  targetCode: DetectedPromptLanguage;
} | null {
  const lower = prompt.toLowerCase();

  if (
    /(?:\b(?:in|into|to|answer in|reply in|explain in|translate(?: this| it)?(?: to| into)?)\s+kurdish\b|\bsorani\b|بە\s*کوردی|بکە\s*بە\s*کوردی|وەڵام.*کوردی|وەرگێڕە\s*بۆ\s*کوردی|بالكردية|للكردية)/i.test(
      lower
    )
  ) {
    return { targetLabel: 'Central Kurdish (Sorani / کوردیی ناوەندی)', targetCode: 'ku' };
  }

  if (
    /(?:\b(?:in|into|to|answer in|reply in|explain in|translate(?: this| it)?(?: to| into)?)\s+english\b|بە\s*ئینگلیزی|بکە\s*بە\s*ئینگلیزی|وەڵام.*ئینگلیزی|وەرگێڕە\s*بۆ\s*ئینگلیزی|بالإنكليزية|بالإنجليزية|بالانجليزي|للإنجليزية)/i.test(
      lower
    )
  ) {
    return { targetLabel: 'English', targetCode: 'en' };
  }

  if (
    /(?:\b(?:in|into|to|answer in|reply in|explain in|translate(?: this| it)?(?: to| into)?)\s+arabic\b|بە\s*عەرەبی|بکە\s*بە\s*عەرەبی|وەڵام.*عەرەبی|وەرگێڕە\s*بۆ\s*عەرەبی|بالعربي(?:ة)?|للعربية)/i.test(
      lower
    )
  ) {
    return { targetLabel: 'Arabic', targetCode: 'ar' };
  }

  return null;
}

function classifySingleTextLanguage(text: string): DetectedPromptLanguage {
  const rtlCount = text.match(RTL_CHAR_GLOBAL_RE)?.length ?? 0;
  const latinCount = text.match(LATIN_CHAR_GLOBAL_RE)?.length ?? 0;

  if (rtlCount > 0 && rtlCount >= latinCount * 0.35) {
    const soraniChars = text.match(SORANI_CHAR_RE)?.length ?? 0;
    const soraniWords = text.match(SORANI_WORD_RE)?.length ?? 0;
    const arabicOnlyChars = text.match(ARABIC_ONLY_CHAR_RE)?.length ?? 0;
    const arabicWords = text.match(ARABIC_WORD_RE)?.length ?? 0;

    // Sorani Kurdish frequently uses ڵ/ڕ/ۆ/ێ/ە/پ/چ/ژ/گ/ڤ and Sorani particles
    const soraniScore = soraniChars * 2 + soraniWords * 4;
    const arabicScore = arabicOnlyChars * 2 + arabicWords * 4;

    if (soraniScore > 0 && soraniScore >= arabicScore) {
      return 'ku';
    }
    if (arabicScore > 0 && arabicScore > soraniScore) {
      return 'ar';
    }
    // Check Kurdish yeh (\u06CC) / kaf (\u06A9) vs Arabic (\u064A / \u0643)
    const hasKurdishKafYeh = /[\u06A9\u06CC]/.test(text);
    const hasArabicKafYeh = /[\u0643\u064A]/.test(text);
    if (hasKurdishKafYeh && !hasArabicKafYeh) {
      return 'ku';
    }
    if (hasArabicKafYeh && !hasKurdishKafYeh) {
      return 'ar';
    }
    return 'other';
  }

  if (latinCount > 0) {
    if (NON_ENGLISH_LATIN_CHAR_RE.test(text)) {
      return 'other';
    }
    const enWordHits = text.match(ENGLISH_HINT_WORD_RE)?.length ?? 0;
    if (enWordHits >= 1) {
      return 'en';
    }
    return 'other';
  }

  return 'other';
}

export function detectPromptLanguage(
  prompt: string,
  history: Array<{ role: string; text: string }> = []
): PromptLanguageDetection {
  const trimmed = prompt.trim();
  const explicit = detectExplicitLanguageRequest(trimmed);
  if (explicit) {
    return {
      language: explicit.targetCode,
      explicitTarget: explicit.targetLabel,
      direction: explicit.targetCode === 'ku' || explicit.targetCode === 'ar' ? 'rtl' : 'ltr',
    };
  }

  let detected = classifySingleTextLanguage(trimmed);

  // For ultra-short follow-ups (e.g. "2?", "example", "زیاتر"), consult recent user turn
  const alphaLen = trimmed.replace(/[^A-Za-z\u0600-\u06FF]/g, '').length;
  if (alphaLen < 3 || detected === 'other') {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const turn = history[i];
      if (turn?.role === 'user' && turn.text?.trim()) {
        const histLang = classifySingleTextLanguage(turn.text);
        if (detected === 'other' && alphaLen < 3 && histLang !== 'other') {
          detected = histLang;
        }
        break;
      }
    }
  }

  const direction: 'rtl' | 'ltr' =
    detected === 'ku' || detected === 'ar'
      ? 'rtl'
      : detected === 'en'
      ? 'ltr'
      : detectTextDirection(trimmed, 'ltr');

  return {
    language: detected,
    explicitTarget: null,
    direction,
  };
}
