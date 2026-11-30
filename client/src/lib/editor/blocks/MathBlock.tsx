/**
 * MathBlock - LaTeX math formula block.
 *
 * Supports both editing mode (textarea input) and rendered mode
 * (KaTeX display). Click to edit, Shift+Enter or blur to save.
 */
import { useState, useRef, useEffect, useCallback } from 'react';
import type { Block } from '../types';
import katex from 'katex';
import { useI18n } from '../../../i18n';

/**
 * Props for MathBlock component.
 *
 * @property block - Block data with latex in props
 * @property onPropsChange - Callback to update block props
 */
interface Props {
  block: Block;
  onPropsChange: (props: Partial<Block['props']>) => void;
}

/**
 * Renders a LaTeX math block with edit/display toggle.
 *
 * Displays rendered math when latex is set, shows textarea
 * input when editing or when no formula exists yet.
 *
 * @param props - MathBlock props
 * @returns Editable or rendered math block
 */
export function MathBlock({ block, onPropsChange }: Props) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(!block.props.latex);
  const [source, setSource] = useState(block.props.latex || '');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const renderRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!editing && block.props.latex && renderRef.current) {
      try {
        katex.render(block.props.latex, renderRef.current, {
          throwOnError: false,
          displayMode: true,
        });
      } catch {
        renderRef.current.textContent = block.props.latex;
      }
    }
  }, [editing, block.props.latex]);

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
    }
  }, [editing]);

  const handleBlur = useCallback(() => {
    if (source.trim()) {
      onPropsChange({ latex: source });
      setEditing(false);
    }
  }, [source, onPropsChange]);

  if (editing) {
    return (
      <div className="quilt-math-block editing">
        <textarea
          ref={inputRef}
          className="quilt-math-input"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          onBlur={handleBlur}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && e.shiftKey) {
              e.preventDefault();
              handleBlur();
            }
          }}
          placeholder={t('placeholder.math')}
          rows={2}
        />
      </div>
    );
  }

  return (
    <div
      className="quilt-math-block rendered"
      onClick={() => {
        setSource(block.props.latex || '');
        setEditing(true);
      }}
    >
      <div ref={renderRef} className="quilt-math-rendered" />
    </div>
  );
}
