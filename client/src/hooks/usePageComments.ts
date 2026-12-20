import { useEffect, useState } from 'react';
import { fetchComments, type Comment, type CommentNotificationMode } from '../lib/api';

interface PageComments {
  comments: Comment[];
  notificationMode: CommentNotificationMode;
  loaded: boolean;
}

const EMPTY: PageComments = { comments: [], notificationMode: 'replies', loaded: false };
const changeEvent = 'quilt:page-comments-changed';

export function pageCommentsChanged(pageId: string) {
  window.dispatchEvent(new CustomEvent(changeEvent, { detail: pageId }));
}

/** Muting a discussion hides its notification badge without marking its replies as read. */
export function commentNotificationIds(comments: readonly Comment[]): ReadonlySet<string> {
  const open = new Set(comments.filter(({ parentId, resolved, muted }) => !parentId && !resolved && !muted).map(({ id }) => id));
  return new Set(comments.filter(({ id, parentId, unread }) => unread && open.has(parentId ?? id))
    .map(({ id, parentId }) => parentId ?? id));
}

export function usePageComments(pageId?: string, publicLink = false) {
  const [result, setResult] = useState<{ pageId: string; publicLink: boolean; data: PageComments }>();

  useEffect(() => {
    if (!pageId) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    let loading = false;
    let refreshQueued = false;
    const load = async () => {
      if (controller.signal.aborted) return;
      if (loading) {
        refreshQueued = true;
        return;
      }
      loading = true;
      try {
        const { comments, notificationMode = 'replies' } = await fetchComments(pageId, { publicLink, signal: controller.signal, readState: true });
        if (!controller.signal.aborted) setResult({ pageId, publicLink, data: { comments, notificationMode, loaded: true } });
      } catch {
        if (!controller.signal.aborted) setResult({ pageId, publicLink, data: EMPTY });
      } finally {
        loading = false;
        if (refreshQueued) {
          refreshQueued = false;
          void load();
        }
      }
    };
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === pageId) void load();
    };
    void load();
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 5000);
    window.addEventListener(changeEvent, changed);
    window.addEventListener('focus', load);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener(changeEvent, changed);
      window.removeEventListener('focus', load);
    };
  }, [pageId, publicLink]);

  return result && result.pageId === pageId && result.publicLink === publicLink ? result.data : EMPTY;
}
