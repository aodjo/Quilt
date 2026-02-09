/**
 * InlineContent - Renders styled inline content within blocks.
 *
 * Handles rendering of text with various styles (bold, italic, etc.),
 * links, code, LaTeX formulas, and mentions.
 */
import type { InlineContent as InlineContentType } from './types';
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
              {item.mentionType === 'page' ? '' : '@'}{item.name}
            </span>
          );
        }

        // Inline LaTeX
        if (item.styles.latex) {
          let html = item.text;
          try {
            html = katex.renderToString(item.text, { throwOnError: false });
          } catch { /* use raw text */ }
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
          el = <a href={item.styles.link} className="quilt-inline-link" target="_blank" rel="noopener">{el}</a>;
        }

        const inlineStyle: React.CSSProperties = {};
        if (item.styles.textColor) inlineStyle.color = item.styles.textColor;
        if (item.styles.backgroundColor) inlineStyle.backgroundColor = item.styles.backgroundColor;

        return <span key={i} data-index={i} style={Object.keys(inlineStyle).length > 0 ? inlineStyle : undefined}>{el}</span>;
      })}
    </>
  );
}

/**
 * Extracts plain text from inline content array.
 *
 * Mentions are converted to "@name" format.
 * All content is concatenated without separators.
 *
 * @param content - Array of inline content items
 * @returns Plain text representation of the content
 */
export function contentToText(content: InlineContentType[]): string {
  return content.map(c => c.type === 'mention' ? `@${c.name}` : c.text).join('');
}
