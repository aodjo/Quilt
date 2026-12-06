import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { DbDashboardRow } from '../../../../worker/src/lib/database-types';
import { canDropDashboardWidget, type DashboardDropTarget } from './dashboardLayout';

interface DragPointer {
  id: number;
  widgetId: string;
  x: number;
  y: number;
  startX: number;
  startY: number;
  scroll: HTMLElement | null;
  frame?: number;
}

export function useDashboardWidgetDrag(rows: DbDashboardRow[], onMove: (id: string, target: DashboardDropTarget) => void) {
  const root = useRef<HTMLElement>(null);
  const pointer = useRef<DragPointer | undefined>(undefined);
  const [drag, setDrag] = useState<{ widgetId: string; target?: DashboardDropTarget }>();
  useEffect(() => () => {
    if (pointer.current?.frame !== undefined) cancelAnimationFrame(pointer.current.frame);
    pointer.current = undefined;
  }, []);

  function findTarget(current: DragPointer): DashboardDropTarget | undefined {
    const hit = document.elementFromPoint(current.x, current.y);
    if (!hit || !root.current?.contains(hit)) return;
    const boundary = hit.closest<HTMLElement>('[data-dashboard-drop-before]');
    if (boundary) return { kind: 'row', beforeRowId: boundary.dataset.dashboardDropBefore || undefined };
    const slot = hit.closest<HTMLElement>('[data-dashboard-slot]');
    const row = slot?.closest<HTMLElement>('[data-dashboard-row]');
    if (!slot || !row?.dataset.dashboardRow || slot.dataset.dashboardSlot === current.widgetId) return;
    const bounds = slot.getBoundingClientRect();
    const stacked = getComputedStyle(slot).getPropertyValue('--qdb-dashboard-stacked').trim() === '1';
    const target: DashboardDropTarget = { kind: 'widget', rowId: row.dataset.dashboardRow, widgetId: slot.dataset.dashboardSlot,
      after: stacked ? current.y >= bounds.top + bounds.height / 2 : current.x >= bounds.left + bounds.width / 2 };
    if (canDropDashboardWidget(rows, current.widgetId, target)) return target;
  }

  function frame() {
    const current = pointer.current;
    if (!current) return;
    if (current.scroll) {
      const rect = current.scroll.getBoundingClientRect();
      const top = Math.max(0, rect.top) + 50;
      const bottom = Math.min(innerHeight, rect.bottom) - 50;
      if (current.y < top) current.scroll.scrollTop -= Math.min(20, (top - current.y) / 3);
      else if (current.y > bottom) current.scroll.scrollTop += Math.min(20, (current.y - bottom) / 3);
    }
    const target = findTarget(current);
    setDrag((previous) => previous?.widgetId === current.widgetId && JSON.stringify(previous.target) === JSON.stringify(target)
      ? previous : { widgetId: current.widgetId, target });
    current.frame = requestAnimationFrame(frame);
  }

  function finish(element: HTMLButtonElement, id: number, commit: boolean) {
    const current = pointer.current;
    if (current?.id !== id) return;
    pointer.current = undefined;
    if (element.hasPointerCapture(id)) element.releasePointerCapture(id);
    if (current.frame === undefined) return;
    cancelAnimationFrame(current.frame);
    setDrag(undefined);
    const target = commit && findTarget(current);
    if (target) onMove(current.widgetId, target);
  }

  return { root, drag, handle: (widgetId: string) => ({
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (!event.isPrimary || event.button !== 0 || pointer.current) return;
      event.preventDefault();
      let scroll = root.current?.parentElement ?? null;
      while (scroll && !['auto', 'scroll'].includes(getComputedStyle(scroll).overflowY)) scroll = scroll.parentElement;
      pointer.current = { id: event.pointerId, widgetId, x: event.clientX, y: event.clientY,
        startX: event.clientX, startY: event.clientY, scroll };
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
      const current = pointer.current;
      if (current?.id !== event.pointerId) return;
      current.x = event.clientX;
      current.y = event.clientY;
      if (current.frame === undefined && Math.hypot(current.x - current.startX, current.y - current.startY) >= 5) frame();
    },
    onPointerUp: (event: PointerEvent<HTMLButtonElement>) => finish(event.currentTarget, event.pointerId, true),
    onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => finish(event.currentTarget, event.pointerId, false),
    onLostPointerCapture: (event: PointerEvent<HTMLButtonElement>) => finish(event.currentTarget, event.pointerId, false),
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== 'Escape' || !pointer.current) return;
      event.preventDefault();
      event.stopPropagation();
      finish(event.currentTarget, pointer.current.id, false);
    },
  }) };
}
