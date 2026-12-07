import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Trash2, Undo2 } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  fetchDeletedDatabaseProperties, purgeDeletedDatabaseProperties, purgeDeletedDatabaseProperty,
  restoreDeletedDatabaseProperty, type DbData, type DbDeletedProperty, type DbProperty,
} from '../../lib/api';
import { DatabaseViewActionDialog } from './DatabaseViewActionDialog';

export interface DatabasePropertyManagement {
  pageId: string;
  currentData?: DbData;
  onEdit: (property: DbProperty) => void;
  onCreate: () => void;
  onSchemaUpdate: (data: DbData, restoredPropertyId?: string) => void;
}

type PurgeTarget = { mode: 'purgeProperty'; property: DbDeletedProperty } |
  { mode: 'purgeProperties'; properties: DbDeletedProperty[] };

function matchesPropertyName(name: string, search: string): boolean {
  const normalizedName = name.normalize().toLowerCase();
  let position = 0;
  for (const character of search) {
    const index = normalizedName.indexOf(character, position);
    if (index < 0) return false;
    position = index + character.length;
  }
  return true;
}

export function DatabasePropertyManager({ pageId, data, onEdit, onCreate, onSchemaUpdate }: DatabasePropertyManagement & { data: DbData }) {
  const { t } = useI18n();
  const [search, setSearch] = useState('');
  const [archive, setArchive] = useState<DbDeletedProperty[]>();
  const [expanded, setExpanded] = useState(false);
  const [confirm, setConfirm] = useState<PurgeTarget>();
  const [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const requestSequence = useRef(0);
  const restoring = useRef(false);
  const query = search.trim().normalize().toLowerCase();
  const activeProperties = data.schema.properties.filter(({ name }) => matchesPropertyName(name, query));

  const refreshList = () => setRefresh((current) => current + 1);
  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      const sequence = ++requestSequence.current;
      void fetchDeletedDatabaseProperties(pageId, controller.signal).then(({ properties }) => {
        if (!controller.signal.aborted && sequence === requestSequence.current) {
          setArchive(properties);
          setLoadFailed(false);
        }
      }).catch(() => {
        if (!controller.signal.aborted && sequence === requestSequence.current) setLoadFailed(true);
      });
    };
    load();
    window.addEventListener('focus', load);
    return () => {
      controller.abort();
      window.removeEventListener('focus', load);
    };
  }, [pageId, data.revision, refresh]);

  const removeFromList = (ids: string[]) => {
    requestSequence.current++;
    const removed = new Set(ids);
    setArchive((current) => current?.filter(({ deletionId }) => !removed.has(deletionId)));
    refreshList();
  };
  const restore = async ({ id, deletionId }: DbDeletedProperty) => {
    if (restoring.current) return;
    restoring.current = true;
    setBusy(true);
    setError('');
    try {
      const next = await restoreDeletedDatabaseProperty(pageId, deletionId);
      removeFromList([deletionId]);
      onSchemaUpdate(next, id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.deletedProperties.restoreFailed'));
      refreshList();
    } finally {
      restoring.current = false;
      setBusy(false);
    }
  };
  const purge = async (target: PurgeTarget) => {
    const ids = target.mode === 'purgeProperty' ? [target.property.deletionId] : target.properties.map(({ deletionId }) => deletionId);
    const { data: updated } = target.mode === 'purgeProperty' ? await purgeDeletedDatabaseProperty(pageId, target.property.deletionId)
      : await purgeDeletedDatabaseProperties(pageId, ids);
    removeFromList(ids);
    if (updated) onSchemaUpdate(updated);
  };

  return (
    <>
      <input
        type="search"
        aria-label={t('dbx.searchProperties')}
        placeholder={t('dbx.searchProperties')}
        value={search}
        onChange={(event) => setSearch(event.currentTarget.value)}
      />
      <ul className="qdb-schema-properties" aria-label={t('dbx.editProperties')}>
        {activeProperties.map((property) => (
          <li key={property.id}>
            <button type="button" onClick={() => onEdit(property)} disabled={busy}>
              <span>{property.name}</span>
              <small>{t(`dbx.property.type.${property.type}`)}</small>
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </li>
        ))}
        {!activeProperties.length && <li role="status">{t('dbx.noMatchingProperties')}</li>}
        <li><button type="button" onClick={onCreate} disabled={busy}><Plus size={14} /> {t('dbx.addProperty')}</button></li>
      </ul>
      {loadFailed ? (
        <div className="qdb-deleted-properties-error" role="alert">
          {t('dbx.deletedProperties.loadFailed')}
          <button type="button" className="qdb-text-button" onClick={refreshList}>{t('dbx.retry')}</button>
        </div>
      ) : !archive && <p role="status">{t('common.loading')}</p>}
      {error && <p className="qdb-error" role="alert">{error}</p>}
      {!!archive?.length && (
        <section className="qdb-deleted-properties" aria-label={t('dbx.deletedProperties.title')}>
          <button
            type="button"
            data-deleted-properties-toggle=""
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            <span>{t('dbx.deletedProperties.title')}</span>
            <span>{archive.length}</span>
            {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
          </button>
          {expanded && (
            <ul>
              {archive.map((property) => (
                <li key={property.deletionId} data-deleted-property-id={property.id}>
                  <span>{property.name}</span>
                  <small>{t(`dbx.property.type.${property.type}`)}</small>
                  <button
                    type="button"
                    data-restore-deleted-property=""
                    aria-label={t('dbx.deletedProperties.restore', { name: property.name })}
                    title={t('page.actions.undo')}
                    disabled={busy || loadFailed}
                    onClick={() => void restore(property)}
                  ><Undo2 size={15} aria-hidden="true" /></button>
                  <button
                    type="button"
                    data-purge-deleted-property=""
                    aria-label={t('dbx.deletedProperties.purge', { name: property.name })}
                    title={t('dbx.deletedProperties.purge', { name: property.name })}
                    disabled={busy || loadFailed}
                    onClick={() => setConfirm({ mode: 'purgeProperty', property })}
                  ><Trash2 size={15} aria-hidden="true" /></button>
                </li>
              ))}
              {archive.length > 1 && (
                <li><button
                  type="button"
                  className="qdb-text-button"
                  disabled={busy || loadFailed}
                  onClick={() => setConfirm({ mode: 'purgeProperties', properties: archive })}
                >{t('dbx.deletedProperties.purgeAll')}</button></li>
              )}
            </ul>
          )}
        </section>
      )}
      {confirm && (
        <DatabaseViewActionDialog
          mode={confirm.mode}
          label={confirm.mode === 'purgeProperty' ? confirm.property.name : ''}
          onConfirm={() => purge(confirm)}
          onClose={() => setConfirm(undefined)}
        />
      )}
    </>
  );
}
