import { useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { DbProperty } from '../../lib/api';
import type { ChartGroup } from '../../lib/databaseChart';
import { useI18n } from '../../i18n';

export interface ChartGroupAxis {
  axis: 'category' | 'series';
  property: DbProperty;
  choices: ChartGroup[];
  hidden: ReadonlySet<string>;
}

export function ChartGroupsDialog({
  axes,
  onToggle,
  onClose,
}: {
  axes: ChartGroupAxis[];
  onToggle: (axis: ChartGroupAxis, key: string, hidden: boolean) => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(100);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const needle = query.trim().toLocaleLowerCase(locale);

  return (
    <dialog
      ref={dialog}
      className="qdb-chart-drilldown qdb-chart-group-dialog"
      aria-label={t('dbx.chart.manageGroups')}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="qdb-chart-drilldown-card">
        <header>
          <h2>{t('dbx.chart.manageGroups')}</h2>
          <button type="button" aria-label={t('dbx.close')} onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <input
          className="qdb-chart-group-search"
          aria-label={t('dbx.chart.searchGroups')}
          placeholder={t('dbx.chart.searchGroups')}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setLimit(100);
          }}
        />
        {axes.map((entry) => {
          const groups = entry.choices.filter((choice) =>
            choice.label.toLocaleLowerCase(locale).includes(needle),
          );
          return (
            <fieldset key={entry.axis}>
              <legend>
                {t(`dbx.chart.${entry.axis}`)} · {entry.property.name}
              </legend>
              {groups.length ? (
                groups.slice(0, limit).map((group) => (
                  <label key={group.key}>
                    <input
                      type="checkbox"
                      checked={!entry.hidden.has(group.key)}
                      onChange={(event) => onToggle(entry, group.key, !event.target.checked)}
                    />
                    {group.label}
                  </label>
                ))
              ) : (
                <p>{t('dbx.chart.noGroups')}</p>
              )}
              {groups.length > limit && (
                <button type="button" onClick={() => setLimit((count) => count + 100)}>
                  {t('dbx.loadMore', { count: groups.length - limit })}
                </button>
              )}
            </fieldset>
          );
        })}
      </div>
    </dialog>
  );
}
