import type { LibraryMoveDestination } from './library-move-types';

export interface WorkspaceCopyRequest {
  ids: string[];
  targetWorkspaceId: string;
  destination: LibraryMoveDestination;
  requestId: string;
}

export interface WorkspaceCopyResult {
  copies: Array<{ sourceId: string; pageId: string; rowId?: string }>;
}
