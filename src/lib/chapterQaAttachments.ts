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
  // Chapter 2 — Exercises, Section Reviews (1–3), and Chapter Review
  {
    id: 'static-ch02-ex-pages-56-60',
    chapterId: 2,
    category: 'exercises',
    sectionId: '1',
    sectionTitle: 'Section 1: What Is Energy?',
    sectionTitleKu: 'کەرتی ١: وزە چییە؟',
    sectionTitleAr: 'القسم ١: ما الطاقة؟',
    title: 'Exercises (Pages 56 & 60) — Kinetic & Potential Energy',
    titleKu: 'ئێکسەرسایسەکان (لاپەڕە ٥٦ و ٦٠) — وزەی جووڵە و وزەی شاراوە',
    titleAr: 'التمارين (صفحة ٥٦ و٦٠) — الطاقة الحركية وطاقة الوضع',
    description:
      'Step-by-step calculations for Exercise 56 (Kinetic Energy) and Page 60 (Gravitational Potential Energy).',
    descriptionKu:
      'شیکارکردنی هەنگاو بە هەنگاوی پرسیارەکانی وزەی جووڵە (ل.٥٦) و وزەی شاراوەی کێشکردن (ل.٦٠).',
    descriptionAr:
      'حلول تفصيلية خطوة بخطوة لمسائل الطاقة الحركية (ص٥٦) وطاقة الوضع الجاذبية (ص٦٠).',
    pageRange: 'Pages 56 & 60',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-02/exercises-section-1-pages-56-60.pdf',
    fileName: 'Chapter_2_Exercises_Pages_56_60.pdf',
    sizeBytes: 113014,
    sortOrder: 10,
    source: 'static',
  },
  {
    id: 'static-ch02-sr-1-page-61',
    chapterId: 2,
    category: 'section_review',
    sectionId: '1',
    sectionTitle: 'Section 1: What Is Energy?',
    sectionTitleKu: 'کەرتی ١: وزە چییە؟',
    sectionTitleAr: 'القسم ١: ما الطاقة؟',
    title: 'Section 1 Review (Page 61) — Forms of Energy & Calculations',
    titleKu: 'سێکشن ڕیڤیوی کەرتی ١ (لاپەڕە ٦١) — جۆرەکانی وزە و هەژمارکردن',
    titleAr: 'مراجعة القسم ١ (صفحة ٦١) — أشكال الطاقة والحسابات',
    description:
      'Complete Section Review 1-2 solutions (Questions 1–8) including mechanical energy types and numerical problems.',
    descriptionKu:
      'وەڵامی تەواوی سێکشن ڕیڤیوی ١-٢ (پرسیاری ١–٨) لەگەڵ جۆرەکانی وزەی میکانیکی و پرسیارە ژمارەییەکان.',
    descriptionAr:
      'حلول مراجعة القسم ١-٢ الكاملة (الأسئلة ١–٨) شاملةً أنواع الطاقة الميكانيكية والمسائل الحسابية.',
    pageRange: 'Page 61',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-02/section-review-1-2-page-61.pdf',
    fileName: 'Chapter_2_Section_Review_1_2_Page_61.pdf',
    sizeBytes: 138300,
    sortOrder: 10,
    source: 'static',
  },
  {
    id: 'static-ch02-sr-2-page-71',
    chapterId: 2,
    category: 'section_review',
    sectionId: '2',
    sectionTitle: 'Section 2: Energy Conversions',
    sectionTitleKu: 'کەرتی ٢: گۆڕانەکانی وزە',
    sectionTitleAr: 'القسم ٢: تحولات الطاقة',
    title: 'Section 2 Review (Page 71) — Energy Conversions',
    titleKu: 'سێکشن ڕیڤیوی کەرتی ٢ (لاپەڕە ٧١) — گۆڕانەکانی وزە',
    titleAr: 'مراجعة القسم ٢ (صفحة ٧١) — تحولات الطاقة',
    description:
      'Complete Section Review 2-2 answers (Questions 1–9) covering energy conversions and transfer methods.',
    descriptionKu:
      'وەڵامی تەواوی سێکشن ڕیڤیوی ٢-٢ (پرسیاری ١–٩) دەربارەی گۆڕانەکانی وزە و شێوازەکانی گواستنەوەی وزە.',
    descriptionAr:
      'إجابات مراجعة القسم ٢-٢ الكاملة (الأسئلة ١–٩) حول تحولات الطاقة وطرق انتقالها.',
    pageRange: 'Page 71',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-02/section-review-2-2-page-71.pdf',
    fileName: 'Chapter_2_Section_Review_2_2_Page_71.pdf',
    sizeBytes: 18757,
    sortOrder: 20,
    source: 'static',
  },
  {
    id: 'static-ch02-sr-3-pages-78-79',
    chapterId: 2,
    category: 'section_review',
    sectionId: '3',
    sectionTitle: 'Section 3: Conservation of Energy',
    sectionTitleKu: 'کەرتی ٣: پاراستنی وزە',
    sectionTitleAr: 'القسم ٣: حفظ الطاقة',
    title: 'Section 3 Review (Pages 78–79) — Law of Conservation of Energy',
    titleKu: 'سێکشن ڕیڤیوی کەرتی ٣ (لاپەڕە ٧٨–٧٩) — یاسای پاراستنی وزە',
    titleAr: 'مراجعة القسم ٣ (صفحات ٧٨–٧٩) — قانون حفظ الطاقة',
    description:
      'Complete Section Review 2-3 answers (Questions 1–8) covering isolated systems and renewable vs. non-renewable energy.',
    descriptionKu:
      'وەڵامی تەواوی سێکشن ڕیڤیوی ٢-٣ (پرسیاری ١–٨) دەربارەی سیستەمی دابڕاو و وزەی نوێبووەوە و نانوێبووەوە.',
    descriptionAr:
      'إجابات مراجعة القسم ٢-٣ الكاملة (الأسئلة ١–٨) حول النظام المعزول والطاقة المتجددة وغير المتجددة.',
    pageRange: 'Pages 78–79',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-02/section-review-2-3-pages-78-79.pdf',
    fileName: 'Chapter_2_Section_Review_2_3_Pages_78_79.pdf',
    sizeBytes: 21061,
    sortOrder: 30,
    source: 'static',
  },
  {
    id: 'static-ch02-cr-pages-80-81',
    chapterId: 2,
    category: 'chapter_review',
    title: 'Chapter Review Two (Pages 80–81) — Questions 1–24',
    titleKu: 'چاپتەر ڕیڤیوی دووەم (لاپەڕە ٨٠–٨١) — پرسیاری ١–٢٤',
    titleAr: 'مراجعة الفصل الثاني (صفحات ٨٠–٨١) — الأسئلة ١–٢٤',
    description:
      'Full 3-page answer key for Chapter 2 Review (Multiple choice, conceptual questions, and numerical problems 1–24).',
    descriptionKu:
      'وەڵامنامەی تەواوی ٣ لاپەڕەیی پێداچوونەوەی بەشی ٢ (هەڵبژاردن، چەمک و پرسیارە ژمارەییەکانی ١–٢٤).',
    descriptionAr:
      'مفتاح الإجابات الكامل من ٣ صفحات لمراجعة الفصل الثاني (الاختيار من متعدد والأسئلة المفاهيمية والحسابية ١–٢٤).',
    pageRange: 'Pages 80–81',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-02/chapter-review-pages-80-81.pdf',
    fileName: 'Chapter_2_Review_Pages_80_81.pdf',
    sizeBytes: 33682,
    sortOrder: 10,
    source: 'static',
  },
  // Chapter 3 — Exercises (p.92 & p.102), Section Reviews (1–2), and Chapter Review
  {
    id: 'static-ch03-ex-page-92',
    chapterId: 3,
    category: 'exercises',
    sectionId: '1',
    sectionTitle: 'Section 1: Temperature & Thermometers',
    sectionTitleKu: 'کەرتی ١: پلەی گەرمی و گەرمیپێوەکان',
    sectionTitleAr: 'القسم ١: درجة الحرارة ومقاييس الحرارة',
    title: 'Exercise (Page 92) — Temperature Scales (°C to K & °F)',
    titleKu: 'ئێکسەرسایس (لاپەڕە ٩٢) — پێوەرەکانی پلەی گەرمی (°C بۆ K و °F)',
    titleAr: 'تمرين (صفحة ٩٢) — مقاييس درجة الحرارة (°C إلى K و°F)',
    description:
      'Step-by-step conversion of 38 °C body temperature into Kelvin (311 K) and degrees Fahrenheit (100.4 °F).',
    descriptionKu:
      'شیکارکردنی هەنگاو بە هەنگاوی گۆڕینی پلەی گەرمی لەش (38 °C) بۆ کڵڤن (311 K) و فەهرەنهایت (100.4 °F).',
    descriptionAr:
      'حل تفصيلي خطوة بخطوة لتحويل درجة حرارة الجسم (38 °C) إلى كلفن (311 K) وفهرنهايت (100.4 °F).',
    pageRange: 'Page 92',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-03/exercise-page-92.pdf',
    fileName: 'Chapter_3_Exercise_Page_92.pdf',
    sizeBytes: 95295,
    sortOrder: 10,
    source: 'static',
  },
  {
    id: 'static-ch03-ex-page-102',
    chapterId: 3,
    category: 'exercises',
    sectionId: '2',
    sectionTitle: 'Section 2: Heat & Specific Heat Capacity',
    sectionTitleKu: 'کەرتی ٢: گەرمی و گەرمی جۆری',
    sectionTitleAr: 'القسم ٢: الحرارة والحرارة النوعية',
    title: 'Exercises (Page 102) — Quantity of Heat & Specific Heat Capacity',
    titleKu: 'ئێکسەرسایسەکان (لاپەڕە ١٠٢) — بڕی گەرمی و گەرمی جۆری',
    titleAr: 'التمارين (صفحة ١٠٢) — كمية الحرارة والسعة الحرارية النوعية',
    description:
      'Step-by-step solutions for Exercises 1 & 2 using Q = m × Cp × ΔT (mass of gold and identifying Aluminum).',
    descriptionKu:
      'شیکارکردنی هەنگاو بە هەنگاوی ئێکسەرسایس ١ و ٢ بە بەکارهێنانی هاوکێشەی Q = m × Cp × ΔT.',
    descriptionAr:
      'حلول تفصيلية خطوة بخطوة للتمرينين ١ و٢ باستخدام العلاقة Q = m × Cp × ΔT.',
    pageRange: 'Page 102',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-03/exercises-page-102.pdf',
    fileName: 'Chapter_3_Exercises_Page_102.pdf',
    sizeBytes: 126519,
    sortOrder: 20,
    source: 'static',
  },
  {
    id: 'static-ch03-sr-1-page-94',
    chapterId: 3,
    category: 'section_review',
    sectionId: '1',
    sectionTitle: 'Section 1: Temperature & Thermometers',
    sectionTitleKu: 'کەرتی ١: پلەی گەرمی و گەرمیپێوەکان',
    sectionTitleAr: 'القسم ١: درجة الحرارة ومقاييس الحرارة',
    title: 'Section 1 Review (Page 94) — Temperature & Thermometers (Q1–Q10)',
    titleKu: 'سێکشن ڕیڤیوی کەرتی ١ (لاپەڕە ٩٤) — پلەی گەرمی و گەرمیپێوەکان (١–١٠)',
    titleAr: 'مراجعة القسم ١ (صفحة ٩٤) — درجة الحرارة ومقاييس الحرارة (١–١٠)',
    description:
      'Complete Section Review 1-3 solutions: Conceptual Questions 1–6 and temperature conversion Problems 7–10.',
    descriptionKu:
      'وەڵامی تەواوی سێکشن ڕیڤیوی ١-٣: پرسیارە چەمکییەکانی ١–٦ و پرسیارە ژمارەییەکانی ٧–١٠.',
    descriptionAr:
      'حلول مراجعة القسم ١-٣ الكاملة: الأسئلة المفاهيمية ١–٦ والمسائل الحسابية لتحويل درجات الحرارة ٧–١٠.',
    pageRange: 'Page 94',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-03/section-review-1-3-page-94.pdf',
    fileName: 'Chapter_3_Section_Review_1_3_Page_94.pdf',
    sizeBytes: 149699,
    sortOrder: 10,
    source: 'static',
  },
  {
    id: 'static-ch03-sr-2-page-105',
    chapterId: 3,
    category: 'section_review',
    sectionId: '2',
    sectionTitle: 'Section 2: Heat & Specific Heat Capacity',
    sectionTitleKu: 'کەرتی ٢: گەرمی و گەرمی جۆری',
    sectionTitleAr: 'القسم ٢: الحرارة والحرارة النوعية',
    title: 'Section 2 Review (Page 105) — Heat, Thermal Equilibrium & Q = m·Cp·ΔT (Q1–Q10)',
    titleKu: 'سێکشن ڕیڤیوی کەرتی ٢ (لاپەڕە ١٠٥) — گەرمی و هاوسەنگی گەرمی (١–١٠)',
    titleAr: 'مراجعة القسم ٢ (صفحة ١٠٥) — الحرارة والاتزان الحراري (١–١٠)',
    description:
      'Complete Section Review 2-3 answers for Questions 1–10 covering specific heat capacity, calories/joules, thermal expansion, and numerical calorimetry problems.',
    descriptionKu:
      'وەڵامی تەواوی سێکشن ڕیڤیوی ٢-٣ بۆ پرسیاری ١–١٠ دەربارەی گەرمی جۆری، کالۆری و جوول، کشانی گەرمی و پرسیارە ژمارەییەکان.',
    descriptionAr:
      'إجابات مراجعة القسم ٢-٣ الكاملة للأسئلة ١–١٠ حول السعة الحرارية النوعية والسعرة/الجول والتمدد الحراري والمسائل الحسابية.',
    pageRange: 'Page 105',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-03/section-review-2-3-page-105.pdf',
    fileName: 'Chapter_3_Section_Review_2_3_Page_105.pdf',
    sizeBytes: 145943,
    sortOrder: 20,
    source: 'static',
  },
  {
    id: 'static-ch03-cr-pages-106-109',
    chapterId: 3,
    category: 'chapter_review',
    title: 'Chapter Review Three (Pages 106–109) — Questions 1–24',
    titleKu: 'چاپتەر ڕیڤیوی سێیەم (لاپەڕە ١٠٦–١٠٩) — پرسیاری ١–٢٤',
    titleAr: 'مراجعة الفصل الثالث (صفحات ١٠٦–١٠٩) — الأسئلة ١–٢٤',
    description:
      'Full 5-page answer key for Chapter 3 Review: Multiple Choice (1–10), Short Answer Questions (11–21), and Numerical Problems (22–24).',
    descriptionKu:
      'وەڵامنامەی تەواوی ٥ لاپەڕەیی پێداچوونەوەی بەشی ٣: هەڵبژاردن (١–١٠)، پرسیاری کورت (١١–٢١) و پرسیارە ژمارەییەکان (٢٢–٢٤).',
    descriptionAr:
      'مفتاح الإجابات الكامل من ٥ صفحات لمراجعة الفصل الثالث: الاختيار من متعدد (١–١٠)، والأسئلة القصيرة (١١–٢١)، والمسائل الحسابية (٢٢–٢٤).',
    pageRange: 'Pages 106–109',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    url: '/chapter-qa/ch-03/chapter-review-pages-106-109.pdf',
    fileName: 'Chapter_3_Review_Pages_106_109.pdf',
    sizeBytes: 209950,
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
