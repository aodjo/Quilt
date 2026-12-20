import { createContext } from 'react';
import type { Comment, CommentTextAnchor } from '../../lib/api';

export const RowCommentContext = createContext<{
  pageId: string;
  canComment: boolean;
  pageDiscussions: boolean;
  minimal: boolean;
  roots: ReadonlyMap<string | undefined, readonly Comment[]>;
  propertyRoots: ReadonlyMap<string, readonly Comment[]>;
  textRoots: readonly Comment[];
  unreadThreads: ReadonlySet<string>;
  draftTextAnchor?: CommentTextAnchor;
  open: (blockId?: string, textAnchor?: CommentTextAnchor, threadId?: string) => void;
  openProperty: (id: string, name: string, allowNewThread: boolean) => void;
} | null>(null);
