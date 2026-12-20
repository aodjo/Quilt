import type { DbStatusFilterTarget } from './database-types';
import type { LibraryDatabaseDropGroup, LibraryDatabasePlacement, LibraryMoveDestination } from './library-move-types';

export interface DatabaseRowMoveSibling {
  pageId: string;
  position: 'before' | 'after';
}

export interface DatabaseRowTransferStatusFilter {
  propertyId: string;
  targets: DbStatusFilterTarget[];
}

export type DatabaseRowViewPlacement = Pick<LibraryDatabasePlacement, 'viewId' | 'linked'> & (
  | {
    rowId: string;
    position: 'before' | 'after';
    titleContains?: string;
    statusFilter?: DatabaseRowTransferStatusFilter;
    group?: LibraryDatabaseDropGroup;
  }
  | { position: 'first'; group: LibraryDatabaseDropGroup }
  | { position: 'last'; group?: LibraryDatabaseDropGroup; titleContains?: string; statusFilter?: DatabaseRowTransferStatusFilter }
);

export interface DatabaseRowMoveRequest {
  rowIds: string[];
  destination: LibraryMoveDestination;
  confirmation?: string;
  insertAtStart?: true;
  sibling?: DatabaseRowMoveSibling;
  placement?: DatabaseRowViewPlacement;
}

export interface DatabaseRowMovePlacement {
  sourceRowId: string;
  pageId: string;
  /** Destination row ID when the page belongs to a different database. */
  rowId?: string;
}

export interface DatabaseRowMoveResult {
  movedIds: string[];
  rows: DatabaseRowMovePlacement[];
  undoId?: string;
}

export interface DatabaseRowMoveStructureLoss {
  hierarchy: number;
  dependencies: number;
}

export interface DatabaseRowMovePropertyLoss {
  code: 'propertyLoss';
  properties: string[];
  confirmation: string;
  structure?: DatabaseRowMoveStructureLoss;
}

export interface DatabaseRowMoveUndoResult {
  restoredIds: string[];
  redoId?: string;
}
