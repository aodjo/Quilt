/**
 * InlineContent - Renders styled inline content within blocks.
 *
 * Handles rendering of text with various styles (bold, italic, etc.),
 * links, code, LaTeX formulas, and mentions.
 *
 * This file is the VIEW layer only. The pure model that operates on
 * `InlineContent[]` (contentToText, splitContentAt, mergeContent, isSameStyles)
 * lives in `./inline` so it can be imported without a JSX-capable runtime.
 * Import those from `./inline` directly — this file deliberately re-exports
 * nothing, so there is exactly one path to the model.
 */
import type { InlineContent as InlineContentType } from './types';
import { mentionText } from './inline';
import katex from 'katex';

/**
 * Props for the InlineContentRenderer component.
 *
 * @property content - Array of inline content items to render
 */
interface Props {
  content: InlineContentType[];
}

/**
 * Renders an array of inline content with appropriate styling.
 *
 * Handles multiple content types:
 * - Text with styles (bold, italic, underline, strikethrough, code)
 * - Links with target="_blank" for security
 * - Inline LaTeX rendered via KaTeX
 * - Mentions for users and pages
 *
 * Page mentions render without a leading '@' and user mentions keep theirs.
 * That string comes from `mentionText` in `./inline` rather than being spelled
 * out here, because the model measures offsets with the same function and the
 * two drifting apart is what caused the page-mention off-by-one.
 *
 * @param props - InlineContentRenderer props
 * @returns React fragment containing styled content, or null if empty
 */
export function InlineContentRenderer({ content }: Props) {
  if (content.length === 0) return null;

  return (
    <>
      {content.map((item, i) => {
        if (item.type === 'mention') {
          return (
            <span
              key={i}
              className={`quilt-mention quilt-mention-${item.mentionType}`}
              data-mention-type={item.mentionType}
              data-mention-id={item.id}
            >
              {mentionText(item)}
            </span>
          );
        }

        // Inline LaTeX
        if (item.styles.latex) {
          let html: string | null = null;
          try {
            html = katex.renderToString(item.text, { throwOnError: false });
          } catch {
            /* Render fallback as text, never as markup. */
          }
          if (html === null)
            return (
              <span key={i} className="quilt-inline-latex">
                {item.text}
              </span>
            );
          return (
            <span
              key={i}
              className="quilt-inline-latex"
              data-latex={item.text}
              contentEditable={false}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          );
        }

        let el: React.ReactNode = item.text;

        if (item.styles.code) {
          el = <code className="quilt-inline-code">{el}</code>;
        }
        if (item.styles.bold) {
          el = <strong>{el}</strong>;
        }
        if (item.styles.italic) {
          el = <em>{el}</em>;
        }
        if (item.styles.underline) {
          el = <u>{el}</u>;
        }
        if (item.styles.strikethrough) {
          el = <s>{el}</s>;
        }
        if (item.styles.link) {
          el = (
            <a href={item.styles.link} className="quilt-inline-link" target="_blank" rel="noopener">
              {el}
            </a>
          );
        }

        const inlineStyle: React.CSSProperties = {};
        if (item.styles.textColor) inlineStyle.color = item.styles.textColor;
        if (item.styles.backgroundColor) inlineStyle.backgroundColor = item.styles.backgroundColor;

        return (
          <span
            key={i}
            data-index={i}
            style={Object.keys(inlineStyle).length > 0 ? inlineStyle : undefined}
          >
            {el}
          </span>
        );
      })}
    </>
  );
}
