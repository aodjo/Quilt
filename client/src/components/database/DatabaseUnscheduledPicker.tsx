import { useId, useRef, useState, type DragEvent } from 'react';
import { ArrowUpRight, FileText } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { DbRow } from '../../lib/api';
import { normalizeSearch } from '../../lib/searchText';
import { positionPropertyPopover } from './propertyPopover';
import './unscheduled-picker.css';

interface Props {
  rows: DbRow[];
  rowTitle: (row: DbRow) => string;
  onOpenRow?: (row: DbRow) => void;
  onScheduleRow?: (row: DbRow) => Promise<unknown>;
  onDragStart?: (event: DragEvent<HTMLButtonElement>, row: DbRow) => void;
  onDragEnd?: () => void;
}

export function DatabaseUnscheduledPicker({ rows, rowTitle, onOpenRow, onScheduleRow, onDragStart, onDragEnd }: Props) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const label = t('dbx.noDate');
  const searchLabel = t('dbx.unscheduled.search');
  const term = normalizeSearch(query);
  const matches = open ? rows.filter((row) => normalizeSearch(rowTitle(row)).includes(term)) : [];

  if (!rows.length && !open) return null;

  const schedule = async (row: DbRow) => {
    if (!onScheduleRow || saving) return;
    setSaving(true);
    setError('');
    search.current?.focus();
    try {
      await onScheduleRow(row);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return <>
    <button type="button" ref={trigger} popoverTarget={id} aria-controls={id} aria-expanded={open}
      aria-haspopup="dialog">
      {t('dbx.unscheduled.count', { count: rows.length })}
    </button>
    <div ref={panel} id={id} popover="auto" role="dialog" aria-label={label}
      className="qdb-property-popover qdb-unscheduled-picker"
      onBeforeToggle={(event) => {
        if (event.newState === 'open' && trigger.current)
          positionPropertyPopover(event.currentTarget, trigger.current, 360);
      }}
      onToggle={({ newState }) => {
        setOpen(newState === 'open');
        if (newState === 'open') search.current?.focus();
        else {
          setQuery('');
          setError('');
        }
      }}>
      <input type="search" ref={search} value={query} placeholder={searchLabel} aria-label={searchLabel}
        onChange={(event) => setQuery(event.currentTarget.value)} />
      {open && <ul aria-label={label} aria-busy={saving}>
        {matches.map((row) => {
          const title = rowTitle(row);
          const content = <><FileText size={15} aria-hidden="true" /><span>{title}</span></>;
          const openRow = () => {
            panel.current?.hidePopover();
            onOpenRow?.(row);
          };
          return <li key={row.id}>
            {onScheduleRow || onOpenRow
              ? <button type="button" className="qdb-unscheduled-picker-title" disabled={saving && !!onScheduleRow}
                  draggable={!!onDragStart && !saving} onDragStart={onDragStart ? (event) => onDragStart(event, row) : undefined}
                  onDragEnd={onDragEnd} onClick={onScheduleRow ? () => void schedule(row) : openRow}>{content}</button>
              : <span className="qdb-unscheduled-picker-title">{content}</span>}
            {onScheduleRow && onOpenRow && <button type="button" className="qdb-unscheduled-picker-open"
              aria-label={t('dbx.openRow', { name: title })} onClick={openRow}>
              <ArrowUpRight size={13} aria-hidden="true" />{t('dbx.open')}
            </button>}
          </li>;
        })}
      </ul>}
      {open && !matches.length && <p role="status">{t(rows.length ? 'sidebar.layout.noRows' : 'dbx.noRows')}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  </>;
}
