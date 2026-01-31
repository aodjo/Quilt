import type { InlineContent as InlineContentType } from './types';

interface Props {
  content: InlineContentType[];
}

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

        return <span key={i} data-index={i}>{el}</span>;
      })}
    </>
  );
}

export function contentToText(content: InlineContentType[]): string {
  return content.map(c => c.type === 'mention' ? `@${c.name}` : c.text).join('');
}
