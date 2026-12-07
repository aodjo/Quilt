import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { DATABASE_CALENDAR_DAY_MS, type CalendarResizeEdge } from '../../../../worker/src/lib/database-date';
import { useI18n } from '../../i18n';
import { calendarCellAtPoint } from '../../lib/calendarDayHit';
import './calendar-resize.css';

interface Props {
  title: string;
  start?: string;
  end?: string;
  onResize: (edge: CalendarResizeEdge, day: string) => void;
}

export function CalendarResizeHandles({ title, start, end, onResize }: Props) {
  const { t } = useI18n();
  const pointer = useRef<{ id: number; edge: CalendarResizeEdge; day: string; calendar: HTMLElement }>(null);
  const [active, setActive] = useState<CalendarResizeEdge>();
  const preview = useRef<HTMLElement>(undefined);
  const highlight = (cell?: HTMLElement) => {
    if (preview.current === cell) return;
    preview.current?.removeAttribute('data-calendar-resize-preview');
    cell?.setAttribute('data-calendar-resize-preview', '');
    preview.current = cell;
  };
  useEffect(() => () => preview.current?.removeAttribute('data-calendar-resize-preview'), []);
  const clear = (event: PointerEvent<HTMLButtonElement>) => {
    if (pointer.current?.id !== event.pointerId) return;
    pointer.current = null;
    highlight();
    setActive(undefined);
  };

  const handle = (edge: CalendarResizeEdge, day: string) => (
    <button type="button" className="qdb-calendar-resize-handle"
      data-edge={edge} data-date={day} data-resize-active={active === edge || undefined}
      aria-label={t(edge === 'start' ? 'dbx.calendar.resizeStart' : 'dbx.calendar.resizeEnd', { title })}
      onPointerDown={(event) => {
        if (event.button !== 0 || pointer.current) return;
        const calendar = event.currentTarget.closest<HTMLElement>('.qdb-calendar');
        if (!calendar) return;
        event.preventDefault();
        event.stopPropagation();
        pointer.current = { id: event.pointerId, edge, day, calendar };
        setActive(edge);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const current = pointer.current;
        if (current?.id !== event.pointerId || current.edge !== edge) return;
        const cell = calendarCellAtPoint(current.calendar, event.clientX, event.clientY);
        highlight(cell?.dataset.calendarDate === current.day ? undefined : cell);
      }}
      onPointerUp={(event) => {
        const current = pointer.current;
        if (current?.id !== event.pointerId || current.edge !== edge) return;
        event.stopPropagation();
        const target = calendarCellAtPoint(current.calendar, event.clientX, event.clientY)?.dataset.calendarDate;
        clear(event);
        if (target && target !== current.day) onResize(edge, target);
      }}
      onPointerCancel={clear}
      onLostPointerCapture={clear}
      onDragStart={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        event.stopPropagation();
        const direction = event.key === 'ArrowLeft' ? -1 : 1;
        const next = new Date(Date.parse(day) + direction * DATABASE_CALENDAR_DAY_MS);
        if (next.getUTCFullYear() >= 0 && next.getUTCFullYear() <= 9999)
          onResize(edge, next.toISOString().slice(0, 10));
      }} />
  );

  return <span className="qdb-calendar-resize-controls">
    {start && handle('start', start)}
    {end && handle('end', end)}
  </span>;
}
