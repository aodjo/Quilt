import type { Comment } from '../../lib/api';

export const COMMENT_LOCATION_EVENT = 'quilt:comment-location';

export interface CommentLocationDetail {
  pageId: string;
  root: Comment;
}

export function revealCommentLocation(pageId: string, root: Comment): void {
  document.dispatchEvent(new CustomEvent<CommentLocationDetail>(COMMENT_LOCATION_EVENT, {
    detail: { pageId, root },
  }));
}
