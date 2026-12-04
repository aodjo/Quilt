import type { DbData } from './database-types';

export interface TrashListItem {
  trashId: string;
  title: string;
  type: 'doc' | 'database';
  icon: string;
  updatedAt: number;
  deletedAt: number;
  expiresAt: number;
  scope: 'personal' | 'team' | null;
  teamspace?: { id: string; name: string };
  parentPath: Array<{ id: string; title: string }>;
  lastEditor?: { id: string; name: string };
  restorePlacement?: 'personal' | 'workspace-root';
}

export interface TrashPreview {
  item: TrashListItem;
  preview: { type: 'doc'; content: string } | { type: 'database'; data: DbData }
    | { type: 'unavailable'; reason: 'protected' | 'unsupported' | 'missing' };
}
