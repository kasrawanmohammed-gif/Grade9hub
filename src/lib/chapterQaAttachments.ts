import { ChapterQaAttachment, ChapterSectionQACategory } from '../types';

/**
 * Lightweight static manifest for Chapter & Section Q&A answer files stored under
 * `public/chapter-qa/ch-<01..11>/...`.
 *
 * Served directly as static assets (HTML/CDN/Express static) so 700+ students can
 * open PDFs and worked-solution images simultaneously without bloating the JS bundle
 * or adding database/server load during exam peaks.
 */
export const STATIC_CHAPTER_QA_ATTACHMENTS: readonly ChapterQaAttachment[] = [
  {
    id: 'static-ch01-ex-page-14',
    chapterId: 1,
    category: 'exercises',
    sectionId: '1',
    sectionTitle: 'Section 1: Work and Power',
    sectionTitleKu: 'کەرتی ١: ئیش و توانا',
    sectionTitleAr: 'القسم ١: الشغل والقدرة',
    title: 'Exercise (Page 14) — Work & Displacement',
    titleKu: 'ئێکسەرسایس (لاپەڕە ١٤) — ئیش و لادان',
    titleAr: 'تمرين (صفحة ١٤) — الشغل والإزاحة',
    description: 'Step-by-step worked solutions for work and displacement problems on Page 14.',
    descriptionKu: 'شیکارکردنی هەنگاو بە هەنگاوی پرسیارەکانی ئیش و لادان لە لاپەڕە ١٤.',
    descriptionAr: 'حلول تفصيلية خطوة بخطوة لمسائل الشغل والإزاحة في صفحة ١٤.',
    pageRange: 'Page 14',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-01/exercise-page-14.pdf',
    fileName: 'Chapter_1_Exercise_Page_14.pdf',
    sizeBytes: 87800,
    sortOrder: 10,
    source: 'static',
  },
  {
    id: 'static-ch01-ex-pages-18-20',
    chapterId: 1,
    category: 'exercises',
    sectionId: '1',
    sectionTitle: 'Section 1: Work and Power',
    sectionTitleKu: 'کەرتی ١: ئیش و توانا',
    sectionTitleAr: 'القسم ١: الشغل والقدرة',
    title: 'Section Review & Exercises (Pages 18–20) — Work & Power',
    titleKu: 'سێکشن ڕیڤیو و ئێکسەرسایس (لاپەڕە ١٨–٢٠) — ئیش و توانا',
    titleAr: 'مراجعة القسم والتمارين (صفحات ١٨–٢٠) — الشغل والقدرة',
    description: 'Worked solutions for Exercise (p.18) and Section Review Questions 1–10.',
    descriptionKu: 'شیکارکردنی پرسیارەکانی ئێکسەرسایس (ل.١٨) و سێکشن ڕیڤیو ١–١٠.',
    descriptionAr: 'حلول التمارين (ص١٨) وأسئلة مراجعة القسم ١–١٠.',
    pageRange: 'Pages 18–20',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-01/section-review-and-exercises-pages-18-20.pdf',
    fileName: 'Chapter_1_Section_Review_and_Exercises_Pages_18_20.pdf',
    sizeBytes: 216000,
    sortOrder: 20,
    source: 'static',
  },
  {
    id: 'static-ch01-sr-pages-18-20',
    chapterId: 1,
    category: 'section_review',
    sectionId: '1',
    sectionTitle: 'Section 1: Work and Power',
    sectionTitleKu: 'کەرتی ١: ئیش و توانا',
    sectionTitleAr: 'القسم ١: الشغل والقدرة',
    title: 'Section 1 Review & Exercises (Pages 18–20)',
    titleKu: 'سێکشن ڕیڤیوی کەرتی ١ (لاپەڕە ١٨–٢٠)',
    titleAr: 'مراجعة القسم ١ والتمارين (صفحات ١٨–٢٠)',
    description: 'Complete Section Review answers (Questions 1–10) with summary answer table.',
    descriptionKu: 'وەڵامی تەواوی سێکشن ڕیڤیو (پرسیاری ١–١٠) لەگەڵ خشتەی کۆتایی وەڵامەکان.',
    descriptionAr: 'إجابات مراجعة القسم الكاملة (الأسئلة ١–١٠) مع جدول الإجابات النهائية.',
    pageRange: 'Pages 18–20',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-01/section-review-and-exercises-pages-18-20.pdf',
    fileName: 'Chapter_1_Section_Review_and_Exercises_Pages_18_20.pdf',
    sizeBytes: 216000,
    sortOrder: 10,
    source: 'static',
  },
  {
    id: 'static-ch01-ex-page-28',
    chapterId: 1,
    category: 'exercises',
    sectionId: '2',
    sectionTitle: 'Section 2: Simple Machines',
    sectionTitleKu: 'کەرتی ٢: ئامێرە سادەکان',
    sectionTitleAr: 'القسم ٢: الآلات البسيطة',
    title: 'Exercises (Page 28) — Levers: Nutcracker & Balanced Bar',
    titleKu: 'ئێکسەرسایس (لاپەڕە ٢٨) — نوێڵەکان و باڵانسبار',
    titleAr: 'تمارين (صفحة ٢٨) — الروافع: كسارة الجوز والقضيب المتوازن',
    description: 'Illustrated force advantage and load calculations for Page 28 exercises.',
    descriptionKu: 'هەژمارکردنی قازانجی هێز و قورسایی بە وێنەوە بۆ لاپەڕە ٢٨.',
    descriptionAr: 'حساب الفائدة الميكانيكية والحمل بالرسوم التوضيحية لصفحة ٢٨.',
    pageRange: 'Page 28',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-01/exercises-page-28.pdf',
    fileName: 'Chapter_1_Exercises_Page_28.pdf',
    sizeBytes: 309000,
    sortOrder: 30,
    source: 'static',
  },
  {
    id: 'static-ch01-ex-page-38',
    chapterId: 1,
    category: 'exercises',
    sectionId: '2',
    sectionTitle: 'Section 2: Simple Machines',
    sectionTitleKu: 'کەرتی ٢: ئامێرە سادەکان',
    sectionTitleAr: 'القسم ٢: الآلات البسيطة',
    title: 'Exercise (Page 38) — Wheel & Axle Worked Answers',
    titleKu: 'ئێکسەرسایس (لاپەڕە ٣٨) — چەرخ و تەوەرە',
    titleAr: 'تمرين (صفحة ٣٨) — العجلة والمحور',
    description: 'Worked solutions for Wheel & Axle force advantage and axle radius problems.',
    descriptionKu: 'وەڵامی هەنگاو بە هەنگاو بۆ پرسیارەکانی چەرخ و تەوەرە لە لاپەڕە ٣٨.',
    descriptionAr: 'حلول مفصلة لمسائل العجلة والمحور في صفحة ٣٨.',
    pageRange: 'Page 38',
    fileType: 'image',
    mimeType: 'image/jpeg',
    url: '/chapter-qa/ch-01/exercise-page-38.jpg',
    fileName: 'Chapter_1_Exercise_Page_38.jpg',
    sizeBytes: 31700,
    sortOrder: 40,
    source: 'static',
  },
  {
    id: 'static-ch01-cr-pages-41-46',
    chapterId: 1,
    category: 'chapter_review',
    title: 'Chapter Review One (Pages 41–46) — Questions 1–25',
    titleKu: 'چاپتەر ڕیڤیوی یەکەم (لاپەڕە ٤١–٤٦) — پرسیاری ١–٢٥',
    titleAr: 'مراجعة الفصل الأول (صفحات ٤١–٤٦) — الأسئلة ١–٢٥',
    description: 'Full 4-page answer key for Chapter 1 Review (Work, Power, Simple Machines & Levers).',
    descriptionKu: 'وەڵامنامەی تەواوی ٤ لاپەڕەیی پێداچوونەوەی بەشی ١ (پرسیارەکانی ١–٢٥).',
    descriptionAr: 'مفتاح الإجابات الكامل من ٤ صفحات لمراجعة الفصل الأول (الأسئلة ١–٢٥).',
    pageRange: 'Pages 41–46',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-01/chapter-review-pages-41-46.pdf',
    fileName: 'Chapter_1_Review_Pages_41_46.pdf',
    sizeBytes: 126000,
    sortOrder: 10,
    source: 'static',
  },
];

export function formatAttachmentBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

export function getLocalizedAttachmentText(
  att: ChapterQaAttachment,
  lang: 'en' | 'ku' | 'ar'
): {
  title: string;
  description: string;
  sectionTitle: string;
} {
  const title =
    lang === 'ku'
      ? (att.titleKu || '').trim() || att.title
      : lang === 'ar'
      ? (att.titleAr || '').trim() || att.title
      : att.title;
  const description =
    lang === 'ku'
      ? (att.descriptionKu || '').trim() || att.description || ''
      : lang === 'ar'
      ? (att.descriptionAr || '').trim() || att.description || ''
      : att.description || '';
  const sectionTitle =
    lang === 'ku'
      ? (att.sectionTitleKu || '').trim() || att.sectionTitle || ''
      : lang === 'ar'
      ? (att.sectionTitleAr || '').trim() || att.sectionTitle || ''
      : att.sectionTitle || '';
  return { title, description, sectionTitle };
}

export function getChapterStaticAttachments(
  chapterId?: number,
  category?: ChapterSectionQACategory
): ChapterQaAttachment[] {
  return STATIC_CHAPTER_QA_ATTACHMENTS.filter((att) => {
    if (chapterId !== undefined && att.chapterId !== chapterId) return false;
    if (category !== undefined && att.category !== category) return false;
    return true;
  }).sort((a, b) => a.chapterId - b.chapterId || (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
}
