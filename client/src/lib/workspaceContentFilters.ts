import type { WorkspaceContentAudience, WorkspaceContentFilters } from '../../../worker/src/lib/workspace-content-types';
import type { SearchContentStatus } from '../../../worker/src/lib/search-content-status';

export interface WorkspaceContentFilterDraft {
  contentStatus: SearchContentStatus;
  teamspaceId: string;
  creatorId: string;
  createdFrom: string;
  createdTo: string;
  editedFrom: string;
  editedTo: string;
  audience: WorkspaceContentAudience | '';
  sharedWithId: string;
}

export const emptyWorkspaceContentFilters: WorkspaceContentFilterDraft = {
  contentStatus: 'all',
  teamspaceId: '', creatorId: '', createdFrom: '', createdTo: '', editedFrom: '', editedTo: '', audience: '', sharedWithId: '',
};

function localDayBoundary(value: string, nextDay = false) {
  const parts = /^(\d{4,})-(\d{2})-(\d{2})$/.exec(value);
  if (!parts) return undefined;
  const date = new Date(0);
  date.setFullYear(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]) + (nextDay ? 1 : 0));
  date.setHours(0, 0, 0, 0);
  const time = date.getTime();
  return Number.isFinite(time) ? time : undefined;
}

export function workspaceContentFilterQuery(draft: WorkspaceContentFilterDraft, includeArchiveFilter: boolean): {
  criteria: WorkspaceContentFilters;
  invalidCreated: boolean;
  invalidEdited: boolean;
} {
  const createdFrom = localDayBoundary(draft.createdFrom);
  const createdTo = localDayBoundary(draft.createdTo, true);
  const editedFrom = localDayBoundary(draft.editedFrom);
  const editedTo = localDayBoundary(draft.editedTo, true);

  return {
    criteria: {
      contentStatus: includeArchiveFilter && draft.contentStatus !== 'all' ? draft.contentStatus : undefined,
      teamspaceId: draft.teamspaceId || undefined,
      creatorId: draft.creatorId || undefined,
      createdFrom,
      createdTo,
      editedFrom,
      editedTo,
      audience: draft.audience || undefined,
      sharedWithId: draft.sharedWithId || undefined,
    },
    invalidCreated: Boolean((draft.createdFrom && createdFrom === undefined) || (draft.createdTo && createdTo === undefined) ||
      (createdFrom !== undefined && createdTo !== undefined && createdFrom >= createdTo)),
    invalidEdited: Boolean((draft.editedFrom && editedFrom === undefined) || (draft.editedTo && editedTo === undefined) ||
      (editedFrom !== undefined && editedTo !== undefined && editedFrom >= editedTo)),
  };
}
