/**
 * CodeBlock - Monospace code block with syntax highlighting.
 *
 * Renders content in a <pre> tag with monospace font.
 * Shows language selector dropdown on hover.
 * Applies syntax highlighting using Prism.js.
 */
import { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { EditableContent } from '../EditableContent';
import { contentToText } from '../InlineContent';
import type { Block, InlineContent } from '../types';
import Prism from 'prismjs';
import 'prismjs/components/prism-javascript';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-css';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-java';
import 'prismjs/components/prism-c';
import 'prismjs/components/prism-cpp';
import 'prismjs/components/prism-csharp';
import 'prismjs/components/prism-go';
import 'prismjs/components/prism-rust';
import 'prismjs/components/prism-sql';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-yaml';
import 'prismjs/components/prism-markdown';
import 'prismjs/components/prism-markup';

const LANGUAGES = [
  { id: 'plaintext', label: 'Plain Text' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'jsx', label: 'JSX' },
  { id: 'tsx', label: 'TSX' },
  { id: 'markup', label: 'HTML' },
  { id: 'css', label: 'CSS' },
  { id: 'python', label: 'Python' },
  { id: 'java', label: 'Java' },
  { id: 'c', label: 'C' },
  { id: 'cpp', label: 'C++' },
  { id: 'csharp', label: 'C#' },
  { id: 'go', label: 'Go' },
  { id: 'rust', label: 'Rust' },
  { id: 'sql', label: 'SQL' },
  { id: 'bash', label: 'Bash' },
  { id: 'json', label: 'JSON' },
  { id: 'yaml', label: 'YAML' },
  { id: 'markdown', label: 'Markdown' },
] as const;

/**
 * Props for CodeBlock component.
 *
 * @property block - Block data containing code content
 * @property onContentChange - Callback when content changes
 * @property onKeyDown - Keyboard event handler
 * @property onPropsChange - Callback when block props change (language)
 */
interface Props {
  block: Block;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
  onPropsChange?: (props: Partial<Block['props']>) => void;
}

/**
 * Renders a code block with syntax highlighting and language selector.
 *
 * @param props - CodeBlock props
 * @returns Code block with highlighting and language dropdown on hover
 */
export function CodeBlock({ block, onContentChange, onKeyDown, onPropsChange }: Props) {
  const [isHovered, setIsHovered] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const language = block.props.language || 'plaintext';
  const codeText = useMemo(() => contentToText(block.content), [block.content]);

  const highlightedCode = useMemo(() => {
    if (language === 'plaintext' || !Prism.languages[language]) {
      return escapeHtml(codeText);
    }
    try {
      return Prism.highlight(codeText, Prism.languages[language], language);
    } catch {
      return escapeHtml(codeText);
    }
  }, [codeText, language]);

  const handleLanguageChange = useCallback((langId: string) => {
    onPropsChange?.({ language: langId });
    setDropdownOpen(false);
  }, [onPropsChange]);

  useEffect(() => {
    if (!dropdownOpen) return;
    const handler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [dropdownOpen]);

  useEffect(() => {
    const handleFocusIn = (e: FocusEvent) => {
      // Ignore focus on language selector
      if (dropdownRef.current?.contains(e.target as Node)) {
        return;
      }
      if (containerRef.current?.contains(e.target as Node)) {
        setIsFocused(true);
      }
    };
    const handleFocusOut = (e: FocusEvent) => {
      // Ignore if focus moves to language selector
      if (dropdownRef.current?.contains(e.relatedTarget as Node)) {
        return;
      }
      if (containerRef.current && !containerRef.current.contains(e.relatedTarget as Node)) {
        setIsFocused(false);
      }
    };
    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    return () => {
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
    };
  }, []);

  const currentLang = LANGUAGES.find(l => l.id === language) || LANGUAGES[0];
  const showHighlight = !isFocused && codeText.length > 0;

  return (
    <div
      ref={containerRef}
      className="quilt-code-block"
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => {
        setIsHovered(false);
        if (!dropdownOpen) setDropdownOpen(false);
      }}
    >
      {(isHovered || dropdownOpen) && (
        <div className="quilt-code-lang-selector" ref={dropdownRef}>
          <button
            className="quilt-code-lang-btn"
            onClick={() => setDropdownOpen(!dropdownOpen)}
            type="button"
          >
            {currentLang.label}
            <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
              <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" strokeWidth="1.5" fill="none" />
            </svg>
          </button>
          {dropdownOpen && (
            <div className="quilt-code-lang-dropdown">
              {LANGUAGES.map(lang => (
                <button
                  key={lang.id}
                  className={`quilt-code-lang-option${lang.id === language ? ' selected' : ''}`}
                  onClick={() => handleLanguageChange(lang.id)}
                  type="button"
                >
                  {lang.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="quilt-code-wrapper">
        {showHighlight && (
          <pre
            className="quilt-code-content quilt-code-highlighted"
            aria-hidden="true"
            dangerouslySetInnerHTML={{ __html: highlightedCode }}
          />
        )}
        <EditableContent
          content={block.content}
          onChange={onContentChange}
          onKeyDown={onKeyDown}
          placeholder="코드를 입력하세요..."
          tag="pre"
          className={`quilt-code-content quilt-code-editable${showHighlight ? ' hidden' : ''}`}
        />
      </div>
    </div>
  );
}

/**
 * Escapes HTML special characters for safe display.
 *
 * @param text - Raw text to escape
 * @returns HTML-escaped text
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
