import { useContext, useEffect, type RefObject } from 'react';
import { RowCommentContext } from '../../components/database/rowCommentContext';
import type { CommentTextAnchor } from '../api';
import type { CollaborationClient } from './collaboration';
import { captureCommentTextAnchor } from './commentTextSelection';

interface CommentTarget {
  blockId: string;
  textAnchor?: CommentTextAnchor;
}

const EDITOR_ROOT = '.quilt-editor, .document-readonly';

function selectionElement(node: Node) {
  return node instanceof Element ? node : node.parentElement;
}

export function commentSelectionInRoot(root: HTMLElement): Range | undefined {
  if (!root.isConnected || root.closest('[hidden], [inert]')) return undefined;
  const selection = window.getSelection();
  if (!selection?.rangeCount) return undefined;
  const range = selection.getRangeAt(0);
  const start = selectionElement(range.startContainer);
  const end = selectionElement(range.endContainer);
  return start?.closest(EDITOR_ROOT) === root && end?.closest(EDITOR_ROOT) === root ? range : undefined;
}

export function commentTargetForRange(
  range: Range,
  root: HTMLElement,
  collaboration?: CollaborationClient | null,
): CommentTarget | undefined {
  if (range.collapsed) {
    const element = selectionElement(range.startContainer);
    const block = element?.closest<HTMLElement>('[data-block-id]');
    const blockId = block?.dataset.blockId;
    return blockId && block?.closest(EDITOR_ROOT) === root ? { blockId } : undefined;
  }
  const textAnchor = captureCommentTextAnchor(range, root, collaboration ?? undefined);
  const blockId = textAnchor?.ranges[0]?.blockId;
  return blockId ? { blockId, textAnchor } : undefined;
}

export function useRowTextCommentShortcut(
  rootRef: RefObject<HTMLElement | null>,
  collaboration?: CollaborationClient | null,
  onOpen?: () => void,
) {
  const context = useContext(RowCommentContext);
  useEffect(() => {
    if (!context?.canComment) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey ||
        !event.shiftKey || !(event.metaKey || event.ctrlKey) ||
        (event.code !== 'KeyM' && event.key.toLowerCase() !== 'm')) return;
      const root = rootRef.current;
      const element = event.target instanceof Element ? event.target : null;
      if (!root || !element || element.closest('input, textarea, select, dialog') ||
        (!root.contains(element) && element !== document.body && element !== document.documentElement)) return;
      const range = commentSelectionInRoot(root);
      const target = range && commentTargetForRange(range, root, collaboration);
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      onOpen?.();
      context.open(target.blockId, target.textAnchor);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [rootRef, collaboration, context, onOpen]);
}
