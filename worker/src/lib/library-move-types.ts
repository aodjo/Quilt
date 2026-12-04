export const MAX_LIBRARY_MOVE_PAGES = 100;

export type LibraryMoveDestination =
  | { kind: 'private' }
  | { kind: 'teamspace'; teamId: string }
  | { kind: 'page'; pageId: string };

export interface LibraryMoveRequest {
  ids: string[];
  destination: LibraryMoveDestination;
}

export interface LibraryMoveResult {
  movedIds: string[];
}
