import type { ChapterSectionQACategory } from '../types';

export interface DefaultChapterSectionQAItem {
  id: number;
  chapterId: number;
  category: ChapterSectionQACategory;
  sectionId: string;
  sectionTitle: string;
  sectionTitleKu: string;
  sectionTitleAr: string;
  questionText: string;
  questionTextKu: string;
  questionTextAr: string;
  answerText: string;
  answerTextKu: string;
  answerTextAr: string;
  explanationText: string;
  explanationTextKu: string;
  explanationTextAr: string;
  sourceLabel: string;
  sortOrder: number;
}

export const DEFAULT_CHAPTER_SECTION_QA: DefaultChapterSectionQAItem[] = [];

