import type { DragEvent as ReactDragEvent } from 'react';

const previewCells = (row: HTMLTableRowElement) =>
  Array.from(row.cells).filter((cell) => cell.hasAttribute('data-property-id') || cell.classList.contains('qdb-row-handle-cell'));

export function showTableRowDragPreview(
  event: ReactDragEvent<HTMLButtonElement>,
  handleRow: HTMLTableRowElement,
  rows: HTMLTableRowElement[],
) {
  if (!rows.length) return;
  const document = handleRow.ownerDocument;
  const overlay = document.createElement('div');
  overlay.className = 'qdb-table-row-drag-overlay';
  overlay.inert = true;
  overlay.setAttribute('aria-hidden', 'true');

  const table = document.createElement('table');
  table.className = 'qdb-table qdb-table-row-drag-preview';
  const columns = document.createElement('colgroup');
  const body = table.createTBody();
  table.prepend(columns);

  let width = 0;
  for (const cell of previewCells(handleRow)) {
    const column = document.createElement('col');
    const cellWidth = cell.getBoundingClientRect().width;
    column.style.width = `${cellWidth}px`;
    columns.append(column);
    width += cellWidth;
  }
  table.style.width = `${width}px`;

  // Anchor the last row at the pointer so a long selection extends upward.
  let height = 0;
  const maxHeight = document.documentElement.clientHeight;
  for (let index = rows.length - 1; index >= 0 && height < maxHeight; index--) {
    const row = rows[index];
    height += row.getBoundingClientRect().height;
    const preview = body.insertRow(0);
    preview.dataset.tableDragPreviewRow = row.dataset.rowId ?? '';
    for (const cell of previewCells(row)) {
      const clone = cell.cloneNode(true) as HTMLTableCellElement;
      clone.removeAttribute('style');
      clone.classList.remove('qdb-frozen-column', 'qdb-frozen-row-handle', 'qdb-selected-cell', 'qdb-table-selection-cell');
      clone.querySelectorAll('[id]').forEach((element) => element.removeAttribute('id'));
      clone.querySelectorAll(
        '.qdb-open-row,[data-select-table-row],[data-table-fill-handle],[data-row-discussion-marker],[data-table-property-comment]',
      ).forEach((element) => element.remove());
      preview.append(clone);
    }
  }

  // Native drop targets still handle the move. The overlay renders the preview consistently.
  const transparentImage = document.createElement('canvas');
  transparentImage.width = transparentImage.height = 1;
  overlay.append(table, transparentImage);
  document.body.append(overlay);
  event.dataTransfer.setDragImage(transparentImage, 0, 0);

  const offsetX = event.clientX - handleRow.cells[0].getBoundingClientRect().left;
  const offsetY = event.clientY - handleRow.getBoundingClientRect().top + (body.rows[body.rows.length - 1]?.offsetTop ?? 0);
  const move = ({ clientX, clientY }: { clientX: number; clientY: number }) => {
    overlay.hidden = false;
    table.style.transform = `translate3d(${clientX - offsetX}px, ${clientY - offsetY}px, 0)`;
  };
  move(event);

  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const dismiss = () => {
    controller.abort();
    overlay.remove();
  };
  document.addEventListener('dragover', move, options);
  document.addEventListener('dragleave', (leave) => {
    if (leave.target === document.documentElement && !leave.relatedTarget) overlay.hidden = true;
  }, options);
  document.addEventListener('dragend', dismiss, options);
  document.addEventListener('drop', dismiss, options);
  return dismiss;
}
