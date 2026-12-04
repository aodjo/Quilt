import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Link2, Plus, Trash2 } from 'lucide-react';
import {
  MAX_DATABASE_ROW_LAYOUT_TABS,
  MAX_DATABASE_ROW_LAYOUT_TAB_NAME_LENGTH,
} from '../../../../worker/src/lib/database-types';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import { fetchDatabaseViewIndex, getWorkspaceId } from '../../lib/api';
import type { DatabaseViewIndex, DbData, DbMutation } from '../../lib/api';
import { linkedDatabasePages } from '../../lib/linkedDatabasePages';
import './row-layout-tabs-settings.css';

type TabOperation = Extract<DbMutation, { type: 'database.rowLayout.tabs' }>['operation'];
type ViewLoad = { sourceId: string } & ({ index: DatabaseViewIndex } | { error: string });

function RelationScopeSelect({ value, relations, disabled, onChange }: {
  value: string;
  relations?: DatabaseViewIndex['relations'];
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const { t } = useI18n();
  return (
    <label className="qdb-row-tab-scope">
      <span>{t('dbx.row.tabSettingsScope')}</span>
      <select
        data-row-tab-relation=""
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
      >
        <option value="">{t('dbx.row.tabSettingsAllRows')}</option>
        {!!relations?.length && (
          <optgroup label={t('dbx.row.tabSettingsRelatedRows')}>
            {relations.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </optgroup>
        )}
        {value && !relations?.some(({ id }) => id === value) && (
          <option value={value} disabled>{t('dbx.row.tabSettingsRelationUnavailable')}</option>
        )}
      </select>
    </label>
  );
}

interface Props {
  data: DbData;
  sourceId: string;
  onMutation: (action: DbMutation) => Promise<unknown>;
}

export function RowLayoutTabsSettings({ data, sourceId, onMutation }: Props) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const headingId = useId();
  const addButton = useRef<HTMLButtonElement>(null);
  const sourceSelect = useRef<HTMLSelectElement>(null);
  const saving = useRef(false);
  const workspaceId = pages[sourceId] ? pages[sourceId].workspaceId : getWorkspaceId();
  const sources = linkedDatabasePages(pages, 'database', workspaceId, t('common.untitled'))
    .filter((page) => page.id !== sourceId);
  const bySource = new Map(sources.map((source) => [source.id, source.path]));
  const configured = data.rowLayoutTabs;
  const tabs = configured?.tabs ?? [];
  const atTabLimit = tabs.length >= MAX_DATABASE_ROW_LAYOUT_TABS;
  const [pending, setPending] = useState<TabOperation>();
  const [error, setError] = useState('');
  const [draftId, setDraftId] = useState<string>();
  const [selectedSourceId, selectSource] = useState('');
  const [selectedViewId, selectView] = useState('');
  const [relation, setRelation] = useState('');
  const [editRelationId, setEditRelationId] = useState<string>();
  const [name, setName] = useState<string>();
  const [names, setNames] = useState<Record<string, string>>({});
  const [result, setResult] = useState<ViewLoad>();
  const [reload, setReload] = useState(0);
  const enabled = pending?.type === 'mode' ? pending.tabbed : configured?.enabled ?? false;
  const activeSource = draftId && enabled && bySource.has(selectedSourceId) ? selectedSourceId : '';
  const editingTab = !draftId && enabled ? tabs.find(({ id }) => id === editRelationId) : undefined;
  const sourceToLoad = activeSource || (editingTab && bySource.has(editingTab.sourceId) ? editingTab.sourceId : '');
  const viewResult = result?.sourceId === sourceToLoad ? result : undefined;
  const index = viewResult && 'index' in viewResult ? viewResult.index : undefined;
  const view = index?.views.find(({ id }) => id === selectedViewId) ??
    index?.views.find(({ id }) => id === index.defaultViewId) ?? index?.views[0];
  const draftName = name ?? view?.name ?? '';

  useEffect(() => {
    if (!sourceToLoad) return;
    const controller = new AbortController();
    void fetchDatabaseViewIndex(sourceToLoad, controller.signal, sourceId).then(
      (index) => {
        if (!controller.signal.aborted) setResult({ sourceId: sourceToLoad, index });
      },
      () => {
        if (!controller.signal.aborted) setResult({ sourceId: sourceToLoad, error: t('dbx.row.tabSettingsLoadFailed') });
      },
    );
    return () => controller.abort();
  }, [sourceToLoad, sourceId, reload, t]);

  useLayoutEffect(() => {
    if (draftId) sourceSelect.current?.focus({ preventScroll: true });
  }, [draftId]);

  const mutate = async (operation: TabOperation) => {
    if (saving.current) return false;
    saving.current = true;
    setPending(operation);
    setError('');
    try {
      await onMutation({ type: 'database.rowLayout.tabs', operation });
      return true;
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : t('dbx.row.tabSettingsSaveFailed'));
      return false;
    } finally {
      saving.current = false;
      setPending(undefined);
    }
  };

  const clearDraft = () => {
    setDraftId(undefined);
    selectSource('');
    selectView('');
    setRelation('');
    setName(undefined);
    setResult(undefined);
  };
  const closeDraft = () => {
    clearDraft();
    requestAnimationFrame(() => addButton.current?.focus({ preventScroll: true }));
  };
  const reloadScopeChoices = () => {
    setResult(undefined);
    setReload((value) => value + 1);
  };
  const add = async () => {
    if (!draftId || !activeSource || !view || !draftName.trim() || atTabLimit) return;
    if (relation && !index?.relations?.some(({ id }) => id === relation)) return;
    if (await mutate({
      type: 'add',
      tab: {
        id: draftId, name: draftName.trim(), sourceId: activeSource, viewId: view.id,
        ...(relation && { relationPropertyId: relation }),
      },
    })) closeDraft();
  };
  const rename = async (id: string, nextName: string, oldName: string) => {
    const updated = nextName.trim();
    if (!updated || updated === oldName) return;
    if (await mutate({ type: 'rename', id, name: updated })) {
      setNames((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
    }
  };

  return (
    <section className="qdb-row-tab-settings" data-row-tab-settings="" aria-labelledby={headingId}>
      <h3 id={headingId}>{t('dbx.row.tabSettings')}</h3>
      <label className="qdb-row-tab-mode">
        <span>{t('dbx.row.tabSettingsMode')}</span>
        <input
          type="checkbox"
          data-row-tabs-mode=""
          checked={enabled}
          aria-busy={pending?.type === 'mode' || undefined}
          disabled={!!pending}
          onChange={(event) => {
            const tabbed = event.currentTarget.checked;
            void mutate({ type: 'mode', tabbed }).then((changed) => {
              if (changed && !tabbed) {
                clearDraft();
                setEditRelationId(undefined);
              }
            });
          }}
        />
      </label>
      {enabled && (
        <>
          {tabs.length > 0 && <ol className="qdb-row-tab-settings-list">
            {tabs.map((tab, tabIndex) => {
              const label = names[tab.id] ?? tab.name;
              return (
                <li key={tab.id} data-row-tab-setting={tab.id}>
                  <div className="qdb-row-tab-setting-actions">
                    <input
                      type="text"
                      data-row-tab-rename-input=""
                      aria-label={t('dbx.row.tabSettingsRename', { name: tab.name })}
                      value={label}
                      maxLength={MAX_DATABASE_ROW_LAYOUT_TAB_NAME_LENGTH}
                      readOnly={!!pending}
                      onChange={(event) => setNames((current) => ({ ...current, [tab.id]: event.target.value }))}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        void rename(tab.id, label, tab.name);
                      }}
                    />
                    <button
                      type="button"
                      data-row-tab-rename=""
                      aria-label={t('dbx.row.tabSettingsSaveName', { name: tab.name })}
                      disabled={!!pending || !label.trim() || label.trim() === tab.name}
                      onClick={() => void rename(tab.id, label, tab.name)}
                    >
                      <Check size={15} aria-hidden="true" />
                    </button>
                    {([-1, 1] as const).map((step) => {
                      const up = step === -1;
                      const target = tabs[tabIndex + step];
                      const Chevron = up ? ChevronUp : ChevronDown;
                      return (
                        <button
                          key={step}
                          type="button"
                          data-row-tab-move={up ? 'up' : 'down'}
                          aria-label={t(up ? 'dbx.row.tabSettingsMoveUp' : 'dbx.row.tabSettingsMoveDown', { name: tab.name })}
                          aria-disabled={!!pending || !target}
                          onClick={() => target && void mutate({
                            type: 'move', id: tab.id, targetId: target.id, position: up ? 'before' : 'after',
                          })}
                        >
                          <Chevron size={15} aria-hidden="true" />
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      data-row-tab-edit-relation=""
                      aria-label={t('dbx.row.tabSettingsEditScope', { name: tab.name })}
                      aria-expanded={editingTab?.id === tab.id}
                      data-row-tab-scoped={tab.relationPropertyId ? '' : undefined}
                      disabled={!!pending || !!draftId}
                      onClick={() => {
                        setEditRelationId(editingTab?.id === tab.id ? undefined : tab.id);
                        setError('');
                      }}
                    >
                      <Link2 size={15} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      data-row-tab-delete=""
                      aria-label={t('dbx.row.tabSettingsRemove', { name: tab.name })}
                      disabled={!!pending}
                      onClick={() => {
                        void mutate({ type: 'delete', id: tab.id }).then((changed) => {
                          if (changed && document.activeElement === document.body)
                            addButton.current?.focus({ preventScroll: true });
                        });
                      }}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </button>
                  </div>
                  {bySource.has(tab.sourceId) && <small>{bySource.get(tab.sourceId)}</small>}
                  {editingTab?.id === tab.id && (
                    <>
                      {sourceToLoad && !viewResult && <p role="status">{t('common.loading')}</p>}
                      {viewResult && 'error' in viewResult && (
                        <div className="qdb-row-tab-load-error">
                          <p role="alert">{viewResult.error}</p>
                          <button type="button" disabled={!!pending} onClick={reloadScopeChoices}>
                            {t('dbx.row.retry')}
                          </button>
                        </div>
                      )}
                      <RelationScopeSelect
                        value={pending?.type === 'relation' && pending.id === tab.id
                          ? pending.propertyId ?? '' : tab.relationPropertyId ?? ''}
                        relations={index?.relations}
                        disabled={!!pending}
                        onChange={(propertyId) => void mutate({
                          type: 'relation', id: tab.id, propertyId: propertyId || null,
                        })}
                      />
                    </>
                  )}
                </li>
              );
            })}
          </ol>}
          {draftId ? (
            <form className="qdb-row-tab-picker" onSubmit={(event) => { event.preventDefault(); void add(); }}>
              <label>
                <span>{t('dbx.row.tabSettingsSource')}</span>
                <select
                  ref={sourceSelect}
                  data-row-tab-source=""
                  value={activeSource}
                  disabled={!!pending}
                  onChange={(event) => {
                    selectSource(event.currentTarget.value);
                    selectView('');
                    setRelation('');
                    setName(undefined);
                    setResult(undefined);
                    setError('');
                  }}
                >
                  <option value="">{t('dbx.choose')}</option>
                  {sources.map(({ id, path }) => <option key={id} value={id}>{path}</option>)}
                </select>
              </label>
              {activeSource && !viewResult && <p role="status">{t('common.loading')}</p>}
              {viewResult && 'error' in viewResult && (
                <div className="qdb-row-tab-load-error">
                  <p role="alert">{viewResult.error}</p>
                  <button type="button" onClick={reloadScopeChoices}>
                    {t('dbx.row.retry')}
                  </button>
                </div>
              )}
              {index && !view && <p role="status">{t('dbx.row.tabSettingsNoViews')}</p>}
              {index && view && (
                <>
                  <label>
                    <span>{t('dbx.row.tabSettingsView')}</span>
                    <select
                      data-row-tab-view=""
                      value={view.id}
                      disabled={!!pending}
                      onChange={(event) => { selectView(event.currentTarget.value); setName(undefined); }}
                    >
                      {index.views.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                    </select>
                  </label>
                  {!!index.relations?.length && (
                    <RelationScopeSelect
                      value={relation}
                      relations={index.relations}
                      disabled={!!pending}
                      onChange={setRelation}
                    />
                  )}
                  <label>
                    <span>{t('dbx.row.tabSettingsName')}</span>
                    <input
                      type="text"
                      data-row-tab-name=""
                      value={draftName}
                      maxLength={MAX_DATABASE_ROW_LAYOUT_TAB_NAME_LENGTH}
                      readOnly={!!pending}
                      onChange={(event) => setName(event.currentTarget.value)}
                    />
                  </label>
                </>
              )}
              <div className="qdb-row-tab-picker-actions">
                <button type="button" disabled={!!pending} onClick={closeDraft}>{t('common.cancel')}</button>
                <button type="submit" data-row-tab-save="" disabled={!!pending || !view || !draftName.trim() || atTabLimit}>
                  {t('dbx.row.tabSettingsAdd')}
                </button>
              </div>
            </form>
          ) : (
            <button
              ref={addButton}
              type="button"
              data-row-tab-add=""
              disabled={!!pending || !sources.length || atTabLimit}
              onClick={() => {
                setEditRelationId(undefined);
                setDraftId(crypto.randomUUID());
              }}
            >
              <Plus size={15} aria-hidden="true" />
              {t('dbx.row.tabSettingsAdd')}
            </button>
          )}
          {!sources.length && <p role="status">{t('dbx.link.noDatabases')}</p>}
          {atTabLimit && <p role="status">{t('dbx.row.tabSettingsLimit', { count: MAX_DATABASE_ROW_LAYOUT_TABS })}</p>}
        </>
      )}
      {error && <p className="qdb-row-tab-error" role="alert">{error}</p>}
    </section>
  );
}
