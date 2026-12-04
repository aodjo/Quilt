import { useEffect, useState } from 'react';
import { workspaceContentAudiences } from '../../../worker/src/lib/workspace-content-types';
import { searchContentStatuses, type SearchContentStatus } from '../../../worker/src/lib/search-content-status';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import type { WorkspaceContentFilterDraft } from '../lib/workspaceContentFilters';

type FacetField = 'teamspaceId' | 'creatorId' | 'sharedWithId' | 'audience';
type FacetOption = { id: string; name: string };

function FacetSelect({ field, label, value, options, loading = false, onChange }: {
  field: FacetField;
  label: string;
  value: string;
  options: readonly FacetOption[];
  loading?: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  return <label>
    <span className="settings-label">{label}</span>
    <select className="settings-input" data-workspace-content-filter={field} value={value}
      disabled={loading} onChange={(event) => onChange(event.target.value)}>
      <option value="">{t('trash.filterAll')}</option>
      {value && !options.some(({ id }) => id === value) && <option value={value}>{t('trash.filterUnavailable')}</option>}
      {options.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
    </select>
  </label>;
}

export function WorkspaceContentFilters({ id, workspaceId, draft, hasFilters, showArchiveFilter, invalidCreated, invalidEdited, onChange, onClear }: {
  id: string;
  workspaceId: string;
  draft: WorkspaceContentFilterDraft;
  hasFilters: boolean;
  showArchiveFilter: boolean;
  invalidCreated: boolean;
  invalidEdited: boolean;
  onChange: (patch: Partial<WorkspaceContentFilterDraft>) => void;
  onClear: () => void;
}) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ attempt: number; facets?: api.WorkspaceContentFacets; error?: string }>();
  const current = result?.attempt === attempt ? result : undefined;
  const facets = current?.facets;
  useEffect(() => {
    const controller = new AbortController();
    void api.fetchWorkspaceContentFacets(workspaceId, controller.signal).then(
      (facets) => { if (!controller.signal.aborted) setResult({ attempt, facets }); },
      (error: unknown) => {
        if (!controller.signal.aborted) setResult({ attempt, error: error instanceof Error ? error.message : '' });
      },
    );
    return () => controller.abort();
  }, [attempt, workspaceId]);

  return <section id={id} className="workspace-content-filters" aria-label={t('workspace.content.filters')}>
    <div className="workspace-content-facets">
      {showArchiveFilter && <label>
        <span className="settings-label">{t('search.archiveStatus')}</span>
        <select className="settings-input" data-workspace-content-archive-status="" value={draft.contentStatus}
          onChange={(event) => onChange({ contentStatus: event.target.value as SearchContentStatus })}>
          {searchContentStatuses.map((status) => <option key={status} value={status}>{t(`search.archiveStatus.${status}`)}</option>)}
        </select>
      </label>}
      <FacetSelect field="teamspaceId" label={t('workspace.content.teamspace')} value={draft.teamspaceId}
        options={facets?.teamspaces ?? []} loading={!facets} onChange={(teamspaceId) => onChange({ teamspaceId })} />
      <FacetSelect field="creatorId" label={t('workspace.content.creator')} value={draft.creatorId}
        options={facets?.creators ?? []} loading={!facets} onChange={(creatorId) => onChange({ creatorId })} />
      <FacetSelect field="audience" label={t('workspace.content.audience')} value={draft.audience}
        options={workspaceContentAudiences.map((id) => ({ id, name: t(`workspace.content.audience.${id}`) }))}
        onChange={(audience) => onChange({ audience: audience as WorkspaceContentFilterDraft['audience'] })} />
      <FacetSelect field="sharedWithId" label={t('workspace.content.sharedWith')} value={draft.sharedWithId}
        options={facets?.people ?? []} loading={!facets} onChange={(sharedWithId) => onChange({ sharedWithId })} />
    </div>
    <div className="workspace-content-date-groups">
      {(['created', 'edited'] as const).map((date) => {
        const invalid = date === 'created' ? invalidCreated : invalidEdited;
        return <fieldset key={date}>
          <legend>{t(`workspace.content.${date}Date`)}</legend>
          <div className="workspace-content-date-range">
            {(['From', 'To'] as const).map((suffix) => {
              const field = `${date}${suffix}` as const;
              return <label key={field}>
                <span className="settings-label">{t(`workspace.content.date${suffix}`)}</span>
                <input type="date" className="settings-input" data-workspace-content-filter={field}
                  aria-invalid={invalid || undefined} value={draft[field]}
                  onChange={(event) => onChange({ [field]: event.target.value })} />
              </label>;
            })}
          </div>
        </fieldset>;
      })}
    </div>
    {current?.error !== undefined && <div className="workspace-admin-feedback" role="alert">
      <span>{current.error || t('workspace.content.facetsFailed')}</span>
      <button type="button" className="modal-btn" onClick={() => setAttempt((value) => value + 1)}>{t('trash.retry')}</button>
    </div>}
    <div className="workspace-content-filter-footer">
      {!current && <span role="status">{t('common.loading')}</span>}
      <button type="button" className="modal-btn" data-workspace-content-filter-clear=""
        disabled={!hasFilters} onClick={onClear}>{t('workspace.content.clearFilters')}</button>
    </div>
  </section>;
}
