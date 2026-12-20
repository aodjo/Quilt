import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { revealCommentLocation } from '../components/database/commentLocation';
import type { Comment } from '../lib/api';

const COMMENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function useCommentPermalink(pageId: string, enabled: boolean, includeLocation = true) {
  const location = useLocation();
  const navigate = useNavigate();
  const [openPageId, setOpenPageId] = useState<string>();
  const candidates = new URLSearchParams(location.search).getAll('comment');
  const targetCommentId = enabled && includeLocation && candidates.length === 1 && COMMENT_ID.test(candidates[0])
    ? candidates[0]
    : undefined;
  const open = enabled && (!!targetCommentId || openPageId === pageId);

  const close = () => {
    setOpenPageId(undefined);
    if (!targetCommentId) return;
    const params = new URLSearchParams(location.search);
    params.delete('comment');
    const search = params.toString();
    navigate(
      { pathname: location.pathname, search: search ? `?${search}` : '', hash: location.hash },
      { replace: true, state: location.state, preventScrollReset: true },
    );
  };

  const toggle = () => {
    if (open) close();
    else if (enabled) setOpenPageId(pageId);
  };

  return { open, targetCommentId, close, toggle };
}

export function usePermalinkCommentLocation(
  pageId: string,
  targetCommentId: string | undefined,
  pageRoot: RefObject<HTMLElement | null>,
) {
  const pending = useRef<() => void>(undefined);
  useLayoutEffect(() => () => pending.current?.(), [pageId, targetCommentId]);

  return (thread: Comment, fromPermalink?: boolean) => {
    pending.current?.();
    const reveal = () => revealCommentLocation(pageId, thread);
    const root = pageRoot.current;
    if (!fromPermalink || !targetCommentId || !root) {
      reveal();
      return;
    }
    // Row property data can arrive after the document body and its comments.
    const selector = thread.propertyId
      ? `.qdb-row-property[data-property-id="${CSS.escape(thread.propertyId)}"]`
      : undefined;
    const ready = () => !selector || !!root.querySelector(selector);
    let frame = 0;
    let expiry = 0;
    let observer: MutationObserver | undefined;
    const cancel = () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      window.clearTimeout(expiry);
      if (pending.current === cancel) pending.current = undefined;
    };
    const schedule = () => {
      observer?.disconnect();
      // The comment panel locates in a layout effect. Let the content's listeners mount.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          cancel();
          if (root.isConnected && ready()) reveal();
        });
      });
    };
    pending.current = cancel;
    if (ready()) schedule();
    else {
      observer = new MutationObserver(() => {
        if (ready()) schedule();
      });
      observer.observe(root, { childList: true, subtree: true });
      expiry = window.setTimeout(cancel, 8000);
    }
  };
}
