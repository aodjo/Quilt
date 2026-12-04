export type WorkspaceContentStatus = 'trash' | 'deleted';
export type WorkspaceRestoreDestination = 'original' | 'private';
export type WorkspaceContentPermission = 'view' | 'comment' | 'edit' | 'full';
export type WorkspaceContentAccess = 'restricted' | 'team' | 'workspace' | 'link';

export interface WorkspaceContentItem {
  trashId: string;
  pageId: string;
  title: string;
  type: 'doc' | 'database';
  protected: boolean;
  scope: 'personal' | 'team' | null;
  deletedAt: number;
  expiresAt: number;
  ownerName?: string;
  parentTitle?: string;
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
