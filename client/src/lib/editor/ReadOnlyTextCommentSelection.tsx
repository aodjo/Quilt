import { useCallback, useContext, useEffect, useState, type RefObject } from 'react';
import { MessageSquarePlus } from 'lucide-react';
import { RowCommentContext } from '../../components/database/rowCommentContext';
import { useI18n } from '../../i18n';
import type { CollaborationClient } from './collaboration';
import { commentSelectionInRoot, commentTargetForRange, useRowTextCommentShortcut } from './rowTextCommentSelection';

export function ReadOnlyTextCommentSelection({ rootRef, collaboration }: {
  rootRef: RefObject<HTMLElement | null>;
  collaboration?: CollaborationClient | null;
}) {
  const { t } = useI18n();
  const context = useContext(RowCommentContext);
  const enabled = context?.canComment === true;
  const [selection, setSelection] = useState<{
    target: NonNullable<ReturnType<typeof commentTargetForRange>>;
    x: number;
    y: number;
  }>();
  const dismiss = useCallback(() => setSelection(undefined), []);
  useRowTextCommentShortcut(rootRef, collaboration, dismiss);

  useEffect(() => {
    const root = rootRef.current;
    if (!enabled || !root) return;
    let frame = 0;
    let selecting = false;
    const refresh = () => {
      frame = 0;
      const range = selecting || document.querySelector('dialog[open]') ? undefined : commentSelectionInRoot(root);
      const target = range && !range.collapsed ? commentTargetForRange(range, root, collaboration) : undefined;
      if (!range || !target?.textAnchor) {
        setSelection(undefined);
        return;
      }
      const rect = range.getBoundingClientRect();
      if ((!rect.width && !rect.height) || rect.bottom < 0 || rect.top > window.innerHeight) {
        setSelection(undefined);
        return;
      }
      setSelection({
        target,
        x: Math.max(24, Math.min(window.innerWidth - 24, rect.left + rect.width / 2)),
        y: Math.max(44, rect.top - 8),
      });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(refresh);
    };
    const onPointerDown = (event: PointerEvent) => {
      const element = event.target instanceof Element ? event.target : null;
      if (element?.closest('[data-row-text-comment-action]')) return;
      selecting = !!element && root.contains(element);
      setSelection(undefined);
    };
    const onPointerEnd = () => {
      selecting = false;
      schedule();
    };
    document.addEventListener('selectionchange', schedule);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('pointerup', onPointerEnd);
    document.addEventListener('pointercancel', onPointerEnd);
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('selectionchange', schedule);
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('pointerup', onPointerEnd);
      document.removeEventListener('pointercancel', onPointerEnd);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
    };
  }, [rootRef, collaboration, enabled]);

  useEffect(() => {
    if (!enabled || !selection) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented ||
        document.querySelector('dialog[open]') || !rootRef.current ||
        !(event.target === document.body || (event.target instanceof Node && rootRef.current.contains(event.target)))) return;
      event.preventDefault();
      dismiss();
    };
    document.addEventListener('keydown', onEscape, true);
    return () => document.removeEventListener('keydown', onEscape, true);
  }, [enabled, selection, rootRef, dismiss]);

  if (!context?.canComment || !selection) return null;
  const { target, x, y } = selection;
  return (
    <div className="quilt-format-toolbar" style={{ left: x, top: y }} onMouseDown={(event) => event.preventDefault()}>
      <button
        type="button"
        className="quilt-format-btn"
        data-row-text-comment-action=""
        data-tooltip={t('comments.selectionAction')}
        aria-label={t('comments.selectionAction')}
        aria-keyshortcuts="Control+Shift+M Meta+Shift+M"
        onClick={() => {
          const root = rootRef.current;
          const current = root ? commentSelectionInRoot(root) : undefined;
          const latest = root && current && !current.collapsed
            ? commentTargetForRange(current, root, collaboration) : target;
          dismiss();
          if (latest?.textAnchor) context.open(latest.blockId, latest.textAnchor);
        }}
      >
        <MessageSquarePlus size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
