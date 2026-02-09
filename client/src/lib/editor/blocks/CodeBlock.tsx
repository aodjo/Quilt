/**
 * CodeBlock - Monospace code block with special behaviors.
 *
 * Renders content in a <pre> tag with monospace font.
 * Supports Tab for indentation and Enter for newlines.
 */
import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';

/**
 * Props for CodeBlock component.
 *
 * @property block - Block data containing code content
 * @property onContentChange - Callback when content changes
 * @property onKeyDown - Keyboard event handler
 */
interface Props {
  block: Block;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
}

/**
 * Renders a code block with preformatted text.
 *
 * @param props - CodeBlock props
 * @returns Code block with monospace styling
 */
export function CodeBlock({ block, onContentChange, onKeyDown }: Props) {
  return (
    <div className="quilt-code-block">
      <EditableContent
        content={block.content}
        onChange={onContentChange}
        onKeyDown={onKeyDown}
        placeholder="코드를 입력하세요..."
        tag="pre"
        className="quilt-code-content"
      />
    </div>
  );
}
