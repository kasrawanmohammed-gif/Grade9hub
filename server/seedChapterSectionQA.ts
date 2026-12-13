import { db } from './db.ts';
import { DEFAULT_CHAPTER_SECTION_QA } from '../src/lib/chapterSectionQaDefaults.ts';

export function seedChapterSectionQaIfNeeded(): void {
  if (DEFAULT_CHAPTER_SECTION_QA.length === 0) return;

  const existing = db
    .prepare('SELECT COUNT(*) AS count FROM chapter_section_qa')
    .get() as { count: number };

  if (existing.count > 0) return;

  const insert = db.prepare(
    `INSERT INTO chapter_section_qa
     (chapter_id, category, section_id,
      section_title, section_title_ku, section_title_ar,
      question_text, question_text_ku, question_text_ar,
      answer_text, answer_text_ku, answer_text_ar,
      explanation_text, explanation_text_ku, explanation_text_ar,
      source_label, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const tx = db.transaction(() => {
    for (const item of DEFAULT_CHAPTER_SECTION_QA) {
      insert.run(
        item.chapterId,
        item.category,
        item.sectionId || '',
        item.sectionTitle || '',
        item.sectionTitleKu || '',
        item.sectionTitleAr || '',
        item.questionText,
        item.questionTextKu || '',
        item.questionTextAr || '',
        item.answerText,
        item.answerTextKu || '',
        item.answerTextAr || '',
        item.explanationText || '',
        item.explanationTextKu || '',
        item.explanationTextAr || '',
        item.sourceLabel || '',
        item.sortOrder || 0
      );
    }
  });

  tx();
}
