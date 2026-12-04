import type { LibraryMoveDestination } from './library-move-types';

export interface WorkspaceCopyRequest {
  ids: string[];
  /** When present, ids are logical rows of this source database. */
  sourceDatabaseId?: string;
  targetWorkspaceId: string;
  destination: LibraryMoveDestination;
  requestId: string;
}

export interface WorkspaceCopyResult {
  copies: Array<{ sourceId: string; pageId: string; rowId?: string }>;
}
