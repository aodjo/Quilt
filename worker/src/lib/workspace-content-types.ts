import type { SearchContentStatus } from './search-content-status';

export type WorkspaceContentStatus = 'active' | 'trash' | 'deleted';
export const workspaceContentAudiences = ['private', 'internal', 'workspace', 'external', 'web'] as const;
export type WorkspaceContentAudience = (typeof workspaceContentAudiences)[number];
export type WorkspaceRestoreDestination = 'original' | 'private';
export type WorkspaceContentPermission = 'view' | 'comment' | 'edit' | 'full';
export type WorkspaceContentAccess = 'restricted' | 'team' | 'workspace' | 'link';

export interface WorkspaceContentShare {
  name: string;
  permission: WorkspaceContentPermission;
}

interface WorkspaceContentMetadata {
  pageId: string;
  title: string;
  type: 'doc' | 'database';
  protected: boolean;
  scope: 'personal' | 'team' | null;
  createdAt: number;
  editedAt: number;
  audience: WorkspaceContentAudience;
  ownerName?: string;
  creatorName?: string;
  lastEditorName?: string;
  teamspaceName?: string;
  parentTitle?: string;
  sharedWith?: WorkspaceContentShare[];
}

export interface WorkspaceActiveContentItem extends WorkspaceContentMetadata {
  status: 'active';
  canOpen: boolean;
  archived?: true;
  trashId?: never;
  deletedAt?: never;
  expiresAt?: never;
}

export interface WorkspaceArchivedContentItem extends WorkspaceContentMetadata {
  status: 'trash' | 'deleted';
  trashId: string;
  deletedAt: number;
  expiresAt: number;
  canOpen?: never;
}

export type WorkspaceContentItem = WorkspaceActiveContentItem | WorkspaceArchivedContentItem;

export interface WorkspaceContentFilters {
  contentStatus?: SearchContentStatus;
  teamspaceId?: string;
  creatorId?: string;
  sharedWithId?: string;
  audience?: WorkspaceContentAudience;
  createdFrom?: number;
  createdTo?: number;
  editedFrom?: number;
  editedTo?: number;
}

interface WorkspaceContentFacet {
  id: string;
  name: string;
}

export interface WorkspaceContentFacets {
  teamspaces: WorkspaceContentFacet[];
  creators: WorkspaceContentFacet[];
  people: WorkspaceContentFacet[];
}

export interface WorkspaceContentResults {
  items: WorkspaceContentItem[];
  nextCursor: string | null;
}

export interface WorkspaceContentPermissions {
  generalAccess: WorkspaceContentAccess;
  permission: WorkspaceContentPermission;
  people: { id: string; name: string; permission: WorkspaceContentPermission }[];
  originalContainer: 'personal' | 'team';
  teamName?: string;
  parentTitle?: string;
  inheritedAccess?: { access: WorkspaceContentAccess; permission: WorkspaceContentPermission }[];
  canRestoreOriginal: boolean;
  canRestorePrivate: boolean;
}

export interface WorkspaceContentRestoreResult {
  page: { id: string };
  canOpen: boolean;
}

export type WorkspaceContentManagementStatus = 'active' | 'trash';

export interface WorkspaceContentManagementDetail {
  pageId: string;
  generation: number;
  title: string;
  protected: boolean;
  ownerId?: string;
  parentTitle?: string;
  generalAccess: WorkspaceContentAccess;
  permission: WorkspaceContentPermission;
  people: Array<WorkspaceContentShare & { id: string; inherited?: boolean; inheritedPermission?: WorkspaceContentPermission }>;
  inheritedAccess?: Array<{ access: WorkspaceContentAccess; permission: WorkspaceContentPermission }>;
  members: Array<{ id: string; name: string }>;
  published: boolean;
}

export type WorkspaceContentManagementChange =
  | { kind: 'general'; access: Exclude<WorkspaceContentAccess, 'team'>; permission: WorkspaceContentPermission }
  | { kind: 'grant'; userId: string; permission: WorkspaceContentPermission }
  | { kind: 'revoke'; userId: string }
  | { kind: 'unpublish' };

export type WorkspaceContentManagementRequest = WorkspaceContentManagementChange & { generation: number };
