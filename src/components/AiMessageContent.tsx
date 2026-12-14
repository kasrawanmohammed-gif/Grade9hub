import React from 'react';
import { detectTextDirection } from '../lib/aiLanguage';

interface AiMessageContentProps {
  text: string;
  fallbackDir?: 'rtl' | 'ltr';
  isUser?: boolean;
  isStreaming?: boolean;
}

type MessageBlock =
  | { type: 'spacer' }
  | { type: 'code'; content: string }
  | { type: 'formula'; content: string }
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'bullet-list'; items: string[] }
  | { type: 'ordered-list'; items: string[] }
  | { type: 'paragraph'; text: string };

function cleanLatexFormula(raw: string): string {
  let expr = raw.trim().replace(/^\$\$|\$\$$/g, '').replace(/^\$|\$$/g, '').trim();
  expr = expr
    .replace(/\\text\{([^{}]*)\}/g, '$1')
    .replace(/\\mathrm\{([^{}]*)\}/g, '$1')
    .replace(/\\left|\\right/g, '')
    .replace(/\\times/g, '×')
    .replace(/\\cdot/g, '·')
    .replace(/\\div/g, '÷')
    .replace(/\\pm/g, '±')
    .replace(/\\approx/g, '≈')
    .replace(/\\leq?/g, '≤')
    .replace(/\\geq?/g, '≥')
    .replace(/\\neq/g, '≠')
    .replace(/\\Delta/g, 'Δ')
    .replace(/\\Omega/g, 'Ω')
    .replace(/\\theta/g, 'θ')
    .replace(/\\pi/g, 'π');

  // Iteratively simplify \frac{a}{b} and \sqrt{x}
  for (let i = 0; i < 3; i += 1) {
    expr = expr
      .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1) / ($2)')
      .replace(/\\sqrt\{([^{}]+)\}/g, '√($1)');
  }

  return expr
    .replace(/\^\{2\}|\^2/g, '²')
    .replace(/\^\{3\}|\^3/g, '³')
    .replace(/\\_|\s+/g, ' ')
    .trim();
}

function parseMessageBlocks(raw: string): MessageBlock[] {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const blocks: MessageBlock[] = [];
  let inCodeFence = false;
  let codeLines: string[] = [];
  let inMathFence = false;
  let mathLines: string[] = [];
  let activeBullets: string[] | null = null;
  let activeOrdered: string[] | null = null;

  const flushLists = () => {
    if (activeBullets && activeBullets.length > 0) {
      blocks.push({ type: 'bullet-list', items: activeBullets });
      activeBullets = null;
    }
    if (activeOrdered && activeOrdered.length > 0) {
      blocks.push({ type: 'ordered-list', items: activeOrdered });
      activeOrdered = null;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith('```')) {
      flushLists();
      if (!inCodeFence) {
        inCodeFence = true;
        codeLines = [];
      } else {
        inCodeFence = false;
        blocks.push({ type: 'code', content: codeLines.join('\n') });
        codeLines = [];
      }
      continue;
    }

    if (inCodeFence) {
      codeLines.push(line);
      continue;
    }

    if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) {
      flushLists();
      blocks.push({ type: 'formula', content: cleanLatexFormula(trimmed) });
      continue;
    }

    if (trimmed === '$$') {
      flushLists();
      if (!inMathFence) {
        inMathFence = true;
        mathLines = [];
      } else {
        inMathFence = false;
        if (mathLines.length > 0) {
          blocks.push({ type: 'formula', content: cleanLatexFormula(mathLines.join(' ')) });
        }
        mathLines = [];
      }
      continue;
    }

    if (inMathFence) {
      mathLines.push(line);
      continue;
    }

    if (!trimmed) {
      flushLists();
      const prev = blocks[blocks.length - 1];
      if (prev && prev.type !== 'spacer') {
        blocks.push({ type: 'spacer' });
      }
      continue;
    }

    if (trimmed === '---' || trimmed === '***') {
      flushLists();
      blocks.push({ type: 'spacer' });
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      flushLists();
      const level = Math.min(3, headingMatch[1].length) as 1 | 2 | 3;
      blocks.push({ type: 'heading', level, text: headingMatch[2].trim() });
      continue;
    }

    const bulletMatch = trimmed.match(/^(?:[•▪▸●◦‣–]|\*(?!\*)|-(?!-))\s+(.+)$/);
    if (bulletMatch) {
      if (activeOrdered) flushLists();
      if (!activeBullets) activeBullets = [];
      activeBullets.push(bulletMatch[1].trim());
      continue;
    }

    const orderedMatch = trimmed.match(/^[0-9\u0660-\u0669]+[.)]\s+(.+)$/);
    if (orderedMatch) {
      if (activeBullets) flushLists();
      if (!activeOrdered) activeOrdered = [];
      activeOrdered.push(orderedMatch[1].trim());
      continue;
    }

    flushLists();
    blocks.push({ type: 'paragraph', text: trimmed });
  }

  if (inCodeFence && codeLines.length > 0) {
    blocks.push({ type: 'code', content: codeLines.join('\n') });
  }
  if (inMathFence && mathLines.length > 0) {
    blocks.push({ type: 'formula', content: cleanLatexFormula(mathLines.join(' ')) });
  }
  flushLists();

  while (blocks.length > 0 && blocks[blocks.length - 1].type === 'spacer') {
    blocks.pop();
  }
  return blocks;
}

function renderInlineFormatting(text: string, isUser: boolean): React.ReactNode {
  // Tokenize inline `code/formula`, $latex$, **bold**, and *italic*
  const tokenRegex =
    /(`[^`]+`|\$(?:[^$\n]*[A-Za-z=+\-×÷/\\][^$\n]*)\$|\*\*[^*]+\*\*|\*[^*\n]+\*)/g;
  const parts = text.split(tokenRegex);
  if (parts.length === 1) return text;

  return parts.map((part, idx) => {
    if (!part) return null;
    if (
      (part.startsWith('`') && part.endsWith('`') && part.length > 2) ||
      (part.startsWith('$') && part.endsWith('$') && part.length > 2)
    ) {
      const inner = part.startsWith('$') ? cleanLatexFormula(part) : part.slice(1, -1);
      return (
        <code
          key={idx}
          dir="ltr"
          className={`inline-block rounded-md px-1.5 py-0.5 font-mono text-[0.88em] align-baseline ${
            isUser
              ? 'bg-black/25 text-[#FDE68A]'
              : 'bg-[#F4EFE8] dark:bg-[#292423] text-[#6B1118] dark:text-[#FCD34D] border border-[#E6DFD5] dark:border-[#3A3332]'
          }`}
        >
          {inner}
        </code>
      );
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong
          key={idx}
          className={isUser ? 'font-bold text-white' : 'font-bold text-[#1C1917] dark:text-white'}
        >
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      return (
        <em key={idx} className="italic">
          {part.slice(1, -1)}
        </em>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

export const AiMessageContent: React.FC<AiMessageContentProps> = ({
  text,
  fallbackDir = 'ltr',
  isUser = false,
  isStreaming = false,
}) => {
  const blocks = parseMessageBlocks(text);

  if (blocks.length === 0) {
    return (
      <p dir={detectTextDirection(text, fallbackDir)} className="text-sm leading-relaxed break-words">
        {text}
      </p>
    );
  }

  return (
    <div className="space-y-2 text-sm leading-relaxed">
      {blocks.map((block, index) => {
        const isLastBlock = index === blocks.length - 1;
        const caret =
          isStreaming && isLastBlock ? (
            <span
              aria-hidden="true"
              className="inline-block w-1.5 h-4 ms-1 align-middle rounded-xs bg-[#6B1118] dark:bg-[#E5B742] animate-pulse"
            />
          ) : null;

        if (block.type === 'spacer') {
          return <div key={`sp-${index}`} className="h-1" aria-hidden="true" />;
        }

        if (block.type === 'formula') {
          return (
            <div
              key={`fm-${index}`}
              dir="ltr"
              className={`rounded-xl px-3.5 py-2.5 font-mono text-xs sm:text-[13px] font-semibold overflow-x-auto ${
                isUser
                  ? 'bg-black/25 text-[#FDE68A]'
                  : 'bg-[#F4EFE8] dark:bg-[#292423] text-[#6B1118] dark:text-[#FCD34D] border border-[#E6DFD5] dark:border-[#3A3332]'
              }`}
            >
              {block.content}
              {caret}
            </div>
          );
        }

        if (block.type === 'code') {
          return (
            <pre
              key={`code-${index}`}
              dir="ltr"
              className={`rounded-xl p-3 font-mono text-xs sm:text-[13px] overflow-x-auto leading-relaxed ${
                isUser
                  ? 'bg-black/25 text-[#FDE68A]'
                  : 'bg-[#1C1917] text-[#F5F1EB] border border-[#342E2D]'
              }`}
            >
              <code>{block.content}</code>
              {caret}
            </pre>
          );
        }

        if (block.type === 'heading') {
          const dir = detectTextDirection(block.text, fallbackDir);
          const headingSize =
            block.level === 1
              ? 'text-base sm:text-[17px]'
              : block.level === 2
              ? 'text-[15px] sm:text-base'
              : 'text-sm sm:text-[15px]';
          return (
            <h4
              key={`h-${index}`}
              dir={dir}
              className={`${headingSize} font-bold break-words pt-0.5 ${
                isUser ? 'text-white' : 'text-[#6B1118] dark:text-[#F2A7AE]'
              }`}
            >
              <bdi dir="auto">{renderInlineFormatting(block.text, isUser)}</bdi>
              {caret}
            </h4>
          );
        }

        if (block.type === 'bullet-list') {
          const listDir = detectTextDirection(block.items.join(' '), fallbackDir);
          return (
            <ul
              key={`ul-${index}`}
              dir={listDir}
              className={`list-disc ps-5 space-y-1.5 ${
                isUser
                  ? 'text-white/95 marker:text-[#E5B742]'
                  : 'text-[#1C1917] dark:text-[#EDE7DF] marker:text-[#6B1118] dark:marker:text-[#E5B742]'
              }`}
            >
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx} className="break-words">
                  <bdi dir="auto">{renderInlineFormatting(item, isUser)}</bdi>
                  {isStreaming && isLastBlock && itemIdx === block.items.length - 1 ? caret : null}
                </li>
              ))}
            </ul>
          );
        }

        if (block.type === 'ordered-list') {
          const listDir = detectTextDirection(block.items.join(' '), fallbackDir);
          return (
            <ol
              key={`ol-${index}`}
              dir={listDir}
              className={`list-decimal ps-5 space-y-1.5 ${
                isUser
                  ? 'text-white/95 marker:text-[#E5B742] marker:font-semibold'
                  : 'text-[#1C1917] dark:text-[#EDE7DF] marker:text-[#6B1118] dark:marker:text-[#E5B742] marker:font-semibold'
              }`}
            >
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx} className="break-words">
                  <bdi dir="auto">{renderInlineFormatting(item, isUser)}</bdi>
                  {isStreaming && isLastBlock && itemIdx === block.items.length - 1 ? caret : null}
                </li>
              ))}
            </ol>
          );
        }

        const lineDir = detectTextDirection(block.text, fallbackDir);
        return (
          <p
            key={`p-${index}`}
            dir={lineDir}
            className={`break-words ${
              isUser ? 'text-white' : 'text-[#1C1917] dark:text-[#EDE7DF]'
            }`}
          >
            <bdi dir="auto">{renderInlineFormatting(block.text, isUser)}</bdi>
            {caret}
          </p>
        );
      })}
    </div>
  );
};
