import type { MouseEvent } from 'react';
import type { DbRow } from '../../lib/api';

export interface DatabaseRowDiscussions {
  counts: ReadonlyMap<string, number>;
  canComment: boolean;
  onOpen: (row: DbRow) => void;
}

export function rowDiscussionCount(row: DbRow, discussions?: DatabaseRowDiscussions) {
  return row.pageId ? (discussions?.counts.get(row.id) ?? 0) : 0;
}

export function openRowDiscussionMenu(event: MouseEvent<HTMLElement>, openSelection?: () => boolean) {
  const target = event.target;
  const row = event.currentTarget;
  if (
    event.defaultPrevented ||
    !(target instanceof Element) ||
    target.closest('[data-row-id]') !== row ||
    row.ownerDocument.getSelection()?.isCollapsed === false
  ) return;
  const control = target.closest('button, a, input, textarea, select, [contenteditable], [popover], [role="button"]');
  const tableCellControl = row.matches('tr') && control?.matches('.qdb-cell-trigger,.qdb-cell-checkbox-button') &&
    !control.closest('.qdb-editing-cell');
  if (control && !tableCellControl) return;
  const selector = row.matches('tr') ? '[data-table-row-action-trigger]' : '[data-row-discussion-trigger]';
  const trigger = Array.from(row.querySelectorAll<HTMLButtonElement>(selector))
    .find((button) => (button.dataset.tableRowActionTrigger ?? button.dataset.rowDiscussionTrigger) === row.dataset.rowId);
  if (!trigger) return;
  event.preventDefault();
  event.stopPropagation();
  const openMenu = () => {
    if (!trigger.isConnected || openSelection?.()) return;
    trigger.focus({ preventScroll: true });
    const menuId = trigger.getAttribute('popovertarget');
    if (menuId && !row.ownerDocument.getElementById(menuId)?.matches(':popover-open')) trigger.click();
  };
  if (event.buttons & 2) {
    // Let the right-button release finish before opening an auto-dismiss popover.
    const pending = new AbortController();
    const cancel = () => pending.abort();
    const options = { signal: pending.signal, once: true };
    window.addEventListener('pointerup', () => {
      cancel();
      openMenu();
    }, options);
    window.addEventListener('pointercancel', cancel, options);
    window.addEventListener('blur', cancel, options);
  } else {
    openMenu();
  }
}
