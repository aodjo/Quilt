export const MAX_LIBRARY_MOVE_PAGES = 100;

export type LibraryMoveDestination =
  | { kind: 'private' }
  | { kind: 'teamspace'; teamId: string }
  | { kind: 'page'; pageId: string }
  | { kind: 'database'; databaseId: string };

export interface LibraryDatabaseDropGroup { propertyId: string; key: string }

export type LibraryDatabaseDropPosition = (
  | { position: 'first' | 'last' }
  | { position: 'before' | 'after'; rowId: string }
  | { position: 'calendarDate'; propertyId: string; date: string }
) & { group?: LibraryDatabaseDropGroup; subgroup?: LibraryDatabaseDropGroup };

export type LibraryDatabasePlacement = LibraryDatabaseDropPosition & { viewId: string; linked?: true };

export interface LibraryMoveRequest {
  ids: string[];
  destination: LibraryMoveDestination;
  placement?: LibraryDatabasePlacement;
  rowDestination?: { databaseId: string; rowId: string };
}

export interface LibraryMovedRow {
  pageId: string;
  rowId: string;
}

export interface LibraryMoveResult {
  movedIds: string[];
  undoId?: string;
  /** Canonical row placements for a database destination, including an already-committed retry. */
  rows?: LibraryMovedRow[];
  rowImportHistory?: LibraryRowImportHistoryReceipt;
}

export interface LibraryRowImportHistoryReceipt { id: string; version: number }

export interface LibraryRowImportHistoryRequest extends LibraryRowImportHistoryReceipt {
  direction: 'undo' | 'redo';
  requestId: string;
}

export interface LibraryNestedMoveHistoryRequest {
  undoId: string;
  direction: 'undo' | 'redo';
  expectedVersion: number;
  requestId: string;
}

export interface LibraryNestedMoveHistoryResult {
  movedIds: string[];
  version: number;
}
