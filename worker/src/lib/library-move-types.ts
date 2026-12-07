export const MAX_LIBRARY_MOVE_PAGES = 100;

export type LibraryMoveDestination =
  | { kind: 'private' }
  | { kind: 'teamspace'; teamId: string }
  | { kind: 'page'; pageId: string }
  | { kind: 'database'; databaseId: string };

export type LibraryDatabaseDropPosition = (
  | { position: 'first' | 'last' }
  | { position: 'before' | 'after'; rowId: string }
) & { group?: { propertyId: string; key: string } };

export type LibraryDatabasePlacement = LibraryDatabaseDropPosition & { viewId: string; linked?: true };

export interface LibraryMoveRequest {
  ids: string[];
  destination: LibraryMoveDestination;
  placement?: LibraryDatabasePlacement;
}

export interface LibraryMovedRow {
  pageId: string;
  rowId: string;
}

export interface LibraryMoveResult {
  movedIds: string[];
  /** Canonical row placements for a database destination, including an already-committed retry. */
  rows?: LibraryMovedRow[];
}
