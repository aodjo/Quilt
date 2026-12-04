import { useLayoutEffect, useRef, useState } from 'react';
import { Link2, Table2, X } from 'lucide-react';
import type { DbData, DbProperty, DbRow } from '../../lib/api';
import { rowValue } from '../../lib/databaseView';
import { useI18n } from '../../i18n';
import { CellDisplay } from './CellValue';
import { normalizeSearch } from '../../lib/searchText';

export interface LinkedDestination {
  id: string;
  path: string;
}

export function ChartDrilldown({
  data,
  name,
  rows,
  columns,
  rowTitle,
  onOpenRow,
  onSave,
  destinations,
  onSaveToPage,
  onClose,
}: {
  data: DbData;
  name: string;
  rows: DbRow[];
  columns: DbProperty[];
  rowTitle: (row: DbRow) => string;
  onOpenRow?: (row: DbRow) => void;
  onSave?: (viewId: string) => Promise<void>;
  destinations?: LinkedDestination[];
  onSaveToPage?: (viewId: string, pageId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const attempts = useRef(new Map<string, string>());
  const [choosePage, setChoosePage] = useState(false);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const needle = normalizeSearch(query);
  const matches = destinations?.filter((page) => normalizeSearch(page.path).includes(needle)) ?? [];
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const save = async (pageId?: string) => {
    const submit = pageId && onSaveToPage ? (id: string) => onSaveToPage(id, pageId) : onSave;
    if (busy || !submit) return;
    setError('');
    setBusy(true);
    try {
      const key = pageId ?? '';
      const id = attempts.current.get(key) ?? crypto.randomUUID();
      attempts.current.set(key, id);
      await submit(id);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="qdb-chart-drilldown qdb-chart-rows-dialog"
      aria-label={t('dbx.chart.drilldown')}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="qdb-chart-drilldown-card">
        <header>
          <div>
            <h2>{name}</h2>
            <p>{t('dbx.rowCount', { count: rows.length })}</p>
          </div>
          <div className="qdb-chart-rows-actions">
            {onSave && (
              <button type="button" disabled={busy} onClick={() => void save()}>
                <Table2 size={15} aria-hidden="true" />
                {t('dbx.chart.saveRows')}
              </button>
            )}
            {onSaveToPage && (
              <button
                type="button"
                disabled={busy}
                aria-expanded={choosePage}
                onClick={() => setChoosePage((value) => !value)}
              >
                <Link2 size={15} aria-hidden="true" />
                {t('dbx.link.saveToPage')}
              </button>
            )}
            <button type="button" aria-label={t('dbx.close')} disabled={busy} onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </header>
        {error && <p role="alert">{error}</p>}
        {choosePage && (
          <section className="qdb-linked-destination" aria-label={t('dbx.link.destination')}>
            <input
              autoFocus
              type="search"
              aria-label={t('dbx.link.searchPages')}
              placeholder={t('dbx.link.searchPages')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div>
              {matches.map((page) => (
                <button
                  key={page.id}
                  type="button"
                  disabled={busy}
                  onClick={() => void save(page.id)}
                >
                  {page.path}
                </button>
              ))}
            </div>
            {!matches.length && <p>{t('dbx.link.noPages')}</p>}
          </section>
        )}
        {rows.length ? (
          <div className="qdb-chart-rows-scroll">
            <table>
              <thead>
                <tr>
                  {columns.map((column) => (
                    <th key={column.id} scope="col">
                      {column.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, limit).map((row) => (
                  <tr key={row.id}>
                    {columns.map((column) =>
                      column.type === 'title' ? (
                        <th key={column.id} scope="row">
                          {onOpenRow ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                onClose();
                                onOpenRow(row);
                              }}
                            >
                              {rowTitle(row)}
                            </button>
                          ) : (
                            rowTitle(row)
                          )}
                        </th>
                      ) : (
                        <td key={column.id}>
                          <CellDisplay
                            property={column}
                            value={rowValue(data, row, column)}
                            error={data.errors?.[row.id]?.[column.id]}
                            choices={data.relationOptions?.[column.id]}
                          />
                        </td>
                      ),
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>{t('dbx.noRows')}</p>
        )}
        {rows.length > limit && (
          <button
            type="button"
            className="qdb-text-button"
            onClick={() => setLimit((count) => count + 100)}
          >
            {t('dbx.loadMore', { count: rows.length - limit })}
          </button>
        )}
      </div>
    </dialog>
  );
}
