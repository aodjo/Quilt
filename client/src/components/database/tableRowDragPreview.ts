import type { DragEvent as ReactDragEvent } from 'react';

const previewCells = (row: HTMLTableRowElement) =>
  Array.from(row.cells).filter((cell) => cell.hasAttribute('data-property-id') || cell.classList.contains('qdb-row-handle-cell'));

export function showTableRowDragPreview(
  event: ReactDragEvent<HTMLButtonElement>,
  source: HTMLTableRowElement,
  otherRows: HTMLTableRowElement[],
) {
  const document = source.ownerDocument;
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
  for (const cell of previewCells(source)) {
    const column = document.createElement('col');
    const cellWidth = cell.getBoundingClientRect().width;
    column.style.width = `${cellWidth}px`;
    columns.append(column);
    width += cellWidth;
  }
  table.style.width = `${width}px`;

  // Keep the grabbed row next to the pointer, then show the remaining rows in table order.
  let height = 0;
  for (const row of [source, ...otherRows]) {
    if (height >= document.documentElement.clientHeight) break;
    height += row.getBoundingClientRect().height;
    const preview = body.insertRow();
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

  const offsetX = event.clientX - source.cells[0].getBoundingClientRect().left;
  const offsetY = event.clientY - source.getBoundingClientRect().top;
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
