export interface PageArchiveStatus {
  pageId: string;
  archivedAt: number;
  actorName?: string;
  inherited?: true;
  canUnarchive: boolean;
}
