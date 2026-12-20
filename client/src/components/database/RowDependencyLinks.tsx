import { useState } from 'react';
import { Unlink } from 'lucide-react';
import { dependencyOrder } from '../../../../worker/src/lib/database-dependencies';
import type { DbData, DbRow } from '../../lib/api';
import { useI18n } from '../../i18n';
import './row-dependencies.css';

interface Props {
  data: DbData;
  row: DbRow;
  onOpen: (row: DbRow) => void;
  onChange?: (predecessorId: string, successorId: string, enabled: boolean) => Promise<unknown>;
}

export function RowDependencyLinks({ data, row, onOpen, onChange }: Props) {
  const { t, locale } = useI18n();
  const [predecessorId, setPredecessorId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!data.dependencies) return null;
  const priorIds = new Set(row.dependsOn);
  const predecessors = data.rows.filter((entry) => priorIds.has(entry.id));
  const successors = data.rows.filter((entry) => entry.dependsOn?.includes(row.id));
  if (!onChange && !predecessors.length && !successors.length) return null;
  const titleProperty = data.schema.properties.find(({ type }) => type === 'title')!.id;
  const title = (entry: DbRow) => String(entry.cells[titleProperty] || t('common.untitled'));
  const blocked = new Set([row.id]);
  if (onChange)
    for (const entry of dependencyOrder(data.rows) ?? [])
      if (entry.dependsOn?.some((id) => blocked.has(id))) blocked.add(entry.id);
  const candidates = onChange
    ? data.rows
        .filter((entry) => !blocked.has(entry.id) && !priorIds.has(entry.id))
        .map((entry) => ({ id: entry.id, title: title(entry) }))
        .sort((left, right) => left.title.localeCompare(right.title, locale))
    : [];
  const change = async (predecessor: string, successor: string, enabled: boolean) => {
    if (!onChange || busy) return;
    setBusy(true);
    setError('');
    try {
      await onChange(predecessor, successor, enabled);
      if (enabled) setPredecessorId('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    } finally {
      setBusy(false);
    }
  };
  const renderLinks = (label: string, targets: DbRow[], isPredecessor: boolean) =>
    targets.length > 0 && (
      <div className="qdb-row-dependency-group">
        <span>{label}</span>
        <ul>
          {targets.map((target) => {
            const [before, after] = isPredecessor ? [target, row] : [row, target];
            const removeLabel = t('dbx.dependencies.removeLink', {
              predecessor: title(before),
              successor: title(after),
            });
            return (
              <li key={target.id}>
                <button type="button" onClick={() => onOpen(target)}>
                  {title(target)}
                </button>
                {onChange && (
                  <button
                    type="button"
                    aria-label={removeLabel}
                    title={removeLabel}
                    disabled={busy}
                    onClick={() => void change(before.id, after.id, false)}
                  >
                    <Unlink size={14} aria-hidden="true" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    );
  const selection = candidates.some(({ id }) => id === predecessorId) ? predecessorId : '';
  return (
    <section className="qdb-row-dependencies" aria-label={t('dbx.dependencies.settings')}>
      {renderLinks(t('dbx.dependencies.predecessors'), predecessors, true)}
      {renderLinks(t('dbx.dependencies.successors'), successors, false)}
      {onChange && candidates.length > 0 && (
        <div className="qdb-row-dependency-add">
          <select
            aria-label={t('dbx.dependencies.choosePredecessor')}
            value={selection}
            disabled={busy}
            onChange={(event) => setPredecessorId(event.target.value)}
          >
            <option value="">{t('dbx.dependencies.choosePredecessor')}</option>
            {candidates.map(({ id, title }) => (
              <option key={id} value={id}>
                {title}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!selection || busy}
            onClick={() => void change(selection, row.id, true)}
          >
            {t('dbx.dependencies.addLink')}
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
