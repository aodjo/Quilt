import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Ellipsis, FolderInput, Trash2, X } from 'lucide-react';
import type { DbBulkRowMutation } from '../../../../worker/src/lib/database-types';
import type { DbData, DbOption, DbProperty, DbRow, DbValue } from '../../lib/api';
import { useI18n } from '../../i18n';
import { CellEditor, type CellChoice } from './CellValue';
import './table-bulk-actions.css';

interface Props {
  rows: DbRow[];
  properties: DbProperty[];
  choices: (property: DbProperty) => CellChoice[];
  data: DbData;
  onMutate: (action: DbBulkRowMutation) => Promise<unknown>;
  onClear: () => void;
  onMove?: () => void;
  onRestoreFocus: () => void;
  canDuplicate: boolean;
  onUpload?: (files: File[]) => Promise<string[]>;
  onCreateOption?: (property: DbProperty, name: string) => Promise<DbOption>;
  editRequest?: string;
  deleteRequest?: string;
  contextMenu?: { x: number; y: number; origin: HTMLElement | null; dismiss: () => void };
}

type Panel = { type: 'edit'; propertyId: string } | { type: 'properties' | 'more' | 'delete' };
type ValueMode = 'add' | 'remove' | 'replace';
type BulkValue = { mode: ValueMode; value: DbValue };

const directPropertyCount = 6;
const excludedProperties = new Set<DbProperty['type']>([
  'title', 'formula', 'rollup', 'unique_id', 'button', 'created_time', 'last_edited_time', 'created_by', 'last_edited_by',
]);
const multipleProperties = new Set<DbProperty['type']>(['multi_select', 'person', 'relation', 'file']);

function strings(value: DbValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function BulkPropertyEditor({
  property,
  rows,
  choices,
  busy,
  onUpload,
  onCreateOption,
  onCancel,
  onApply,
}: {
  property: DbProperty;
  rows: DbRow[];
  choices: CellChoice[];
  busy: boolean;
  onUpload?: Props['onUpload'];
  onCreateOption?: (name: string) => Promise<DbOption>;
  onCancel: () => void;
  onApply: (change: BulkValue) => void;
}) {
  const { t } = useI18n();
  const valueRef = useRef<DbValue | undefined>(undefined);
  const validationRef = useRef('');
  const multiple = multipleProperties.has(property.type);
  const first = rows[0]?.cells[property.id] ?? null;
  const firstDate = property.type === 'date' ? JSON.stringify(first) : undefined;
  const mixed = !multiple && rows.some((row) => {
    const value = row.cells[property.id] ?? null;
    return firstDate === undefined ? value !== first : JSON.stringify(value) !== firstDate;
  });
  const files = property.type === 'file';
  const fileValues = files ? [...new Set(rows.flatMap((row) => strings(row.cells[property.id])))] : [];
  const [mode, setMode] = useState<ValueMode>(
    multiple ? (files && !onUpload ? 'remove' : 'add') : 'replace',
  );
  const [value, setValue] = useState<DbValue | undefined>();
  const [editing, setEditing] = useState(property.type !== 'checkbox');
  const [validationError, setValidationError] = useState('');
  const [uploading, setUploading] = useState(false);
  const baseline = multiple
    ? (files && mode === 'remove' ? fileValues : [])
    : (mixed ? null : first);
  const setDraft = (value: DbValue | undefined) => {
    valueRef.current = value;
    setValue(value);
  };
  const reportValidation = (message: string) => {
    validationRef.current = message;
    setValidationError(message);
  };
  const upload = mode === 'add' && onUpload
    ? async (files: File[]) => {
        setUploading(true);
        try {
          return await onUpload(files);
        } finally {
          setUploading(false);
        }
      }
    : undefined;
  const disabled = busy || uploading;
  const chooseMode = (next: 'add' | 'remove') => {
    if (mode === next) return;
    setDraft(undefined);
    reportValidation('');
    setMode(next);
    setEditing(true);
  };
  const save = () => {
    const draft = valueRef.current;
    if (disabled || validationRef.current || draft === undefined) return;
    if (mode === 'replace') {
      onApply({ mode, value: draft });
      return;
    }
    const entries = strings(draft);
    const delta = files && mode === 'remove' ? fileValues.filter((file) => !entries.includes(file)) : entries;
    if (delta.length) onApply({ mode, value: delta });
  };
  const count = rows.length;
  return (
    <section
      className="qdb-table-bulk-panel"
      aria-label={t('dbx.bulk.edit', { name: property.name, count })}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !disabled) {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <header>
        <strong>{t('dbx.bulk.edit', { name: property.name, count })}</strong>
        {multiple ? (
          <div className="qdb-table-bulk-mode">
            {(['add', 'remove'] as const).map((entry) => (
              <button
                key={entry}
                type="button"
                aria-pressed={mode === entry}
                disabled={disabled || (entry === 'add' && files && !onUpload)}
                onClick={() => chooseMode(entry)}
              >
                {t(`dbx.bulk.${entry}`)}
              </button>
            ))}
          </div>
        ) : mixed && <span className="qdb-table-bulk-mixed">{t('dbx.bulk.mixed')}</span>}
      </header>
      <div className="qdb-table-bulk-value">
        <CellEditor
          key={mode}
          property={property}
          choices={choices}
          value={value === undefined ? baseline : value}
          onChange={setDraft}
          editing={editing && !busy}
          onEditingChange={setEditing}
          onValidationError={reportValidation}
          readOnly={busy}
          tabIndex={0}
          onUpload={upload}
          onCreateOption={mode !== 'remove' ? onCreateOption : undefined}
        />
      </div>
      {!editing && property.type === 'date' && validationError && (
        <p className="qdb-table-bulk-error" role="alert">{validationError}</p>
      )}
      <footer>
        {!multiple && property.type !== 'checkbox' && (
          <button type="button" disabled={disabled} onClick={() => {
            setDraft(null);
            reportValidation('');
            setEditing(false);
          }}>
            {t('dbx.cell.clear')}
          </button>
        )}
        <button type="button" disabled={disabled} onClick={onCancel}>{t('dbx.cancel')}</button>
        <button
          type="button"
          className="qdb-table-bulk-primary"
          disabled={disabled}
          onClick={save}
        >
          {t(busy ? 'dbx.saving' : 'dbx.save')}
        </button>
      </footer>
    </section>
  );
}

function BulkTrashDialog({
  count,
  hasSubItems,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  count: number;
  hasSubItems: boolean;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  useEffect(() => {
    const element = dialog.current!;
    const origin = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (origin instanceof HTMLElement && origin.isConnected) origin.focus();
    };
  }, []);
  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-table-bulk-trash"
      aria-labelledby={label}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <h2 id={label}>{t('dbx.bulk.deleteTitle')}</h2>
      <p>{t('dbx.bulk.deleteDescription', { count })}</p>
      {hasSubItems && <p>{t('dbx.bulk.deleteSubItems')}</p>}
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" autoFocus disabled={busy} onClick={onCancel}>{t('dbx.cancel')}</button>
        <button
          type="button"
          className="qdb-table-bulk-danger"
          disabled={busy}
          onClick={onConfirm}
        >
          {t(busy ? 'dbx.saving' : 'dbx.deleteRow')}
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}

function BulkContextMenu({ position, count, busy, onMove, onDuplicate, onTrash }: {
  position: NonNullable<Props['contextMenu']>;
  count: number;
  busy: boolean;
  onMove?: () => void;
  onDuplicate?: () => void;
  onTrash: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const menuitems = (element: HTMLDivElement) => [...element.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  const { x, y, origin, dismiss } = position;
  useLayoutEffect(() => {
    const element = ref.current!;
    if (!element.matches(':popover-open')) element.showPopover();
    const { width, height } = element.getBoundingClientRect();
    const viewport = element.ownerDocument.documentElement;
    element.style.left = `${Math.max(8, Math.min(x, viewport.clientWidth - width - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(y, viewport.clientHeight - height - 8))}px`;
    (menuitems(element)[0] ?? element).focus({ preventScroll: true });
  }, [x, y, origin]);

  const close = (action?: () => void) => {
    ref.current?.hidePopover();
    if (origin?.isConnected) origin.focus({ preventScroll: true });
    dismiss();
    action?.();
  };
  return <div ref={ref} className="qdb-row-menu" data-table-context-menu="" popover="auto" role="menu" tabIndex={-1}
    aria-label={t('dbx.bulk.selected', { count })} onToggle={(event) => { if (event.newState === 'closed') dismiss(); }}
    onKeyDown={(event) => {
      if (!['Escape', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') { close(); return; }
      const items = menuitems(event.currentTarget);
      if (!items.length) return;
      const current = items.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
        (Math.max(current, 0) + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus({ preventScroll: true });
    }}>
    {onDuplicate && <button type="button" role="menuitem" data-table-context-duplicate="" disabled={busy} onClick={() => close(onDuplicate)}>
      <Copy size={14} aria-hidden="true" />{t('dbx.duplicate')}
    </button>}
    <button type="button" role="menuitem" data-table-context-move="" disabled={busy || !onMove} onClick={() => close(onMove)}>
      <FolderInput size={14} aria-hidden="true" />{t('page.actions.move')}
    </button>
    <button type="button" role="menuitem" data-table-context-trash="" className="qdb-danger" disabled={busy} onClick={() => close(onTrash)}>
      <Trash2 size={14} aria-hidden="true" />{t('dbx.deleteRow')}
    </button>
  </div>;
}

export function TableBulkRowActions({
  rows,
  properties,
  choices,
  data,
  onMutate,
  onClear,
  onMove,
  onRestoreFocus,
  canDuplicate,
  onUpload,
  onCreateOption,
  editRequest,
  deleteRequest,
  contextMenu,
}: Props) {
  const { t } = useI18n();
  const ids = rows.map(({ id }) => id);
  const selection = JSON.stringify([...ids].sort());
  const [previousSelection, setPreviousSelection] = useState(selection);
  const [requests, setRequests] = useState<{ edit?: string; delete?: string }>({});
  const [panel, setPanel] = useState<Panel | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const copyAttempt = useRef<{ selection: string; rows: { id: string; newId: string }[] } | null>(null);
  const editable = properties.filter(({ type }) => !excludedProperties.has(type));
  const count = ids.length;
  const selectedProperty = panel?.type === 'edit' ? editable.find(({ id }) => id === panel.propertyId) : undefined;
  const hasEditRequest = !!editRequest && requests.edit !== editRequest;
  const hasDeleteRequest = !!deleteRequest && requests.delete !== deleteRequest;
  if (selection !== previousSelection) {
    setPreviousSelection(selection);
    setPanel(null);
    setError('');
  }
  if (hasEditRequest || hasDeleteRequest) {
    setRequests({ edit: editRequest, delete: deleteRequest });
    if (count) setPanel(hasDeleteRequest ? { type: 'delete' } : { type: 'properties' });
    setError('');
  }
  const open = (next: Panel | null) => {
    if (submitting.current) return;
    setError('');
    setPanel(next);
  };
  const mutate = async (action: DbBulkRowMutation) => {
    if (submitting.current || !count) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await onMutate(action);
      setPanel(null);
      if (action.type !== 'row.bulkUpdate') onClear();
      if (action.type === 'row.bulkDuplicate') copyAttempt.current = null;
      onRestoreFocus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const duplicate = () => {
    if (!canDuplicate || submitting.current) return;
    if (copyAttempt.current?.selection !== selection) {
      copyAttempt.current = { selection, rows: ids.map((id) => ({ id, newId: crypto.randomUUID() })) };
    }
    void mutate({ type: 'row.bulkDuplicate', rows: copyAttempt.current.rows });
  };
  const propertyButtons = (items: DbProperty[]) => items.map((property) => (
    <button
      key={property.id}
      type="button"
      title={property.name}
      data-bulk-property-id={property.id}
      disabled={busy}
      onClick={() => open({ type: 'edit', propertyId: property.id })}
    >
      {property.name}
    </button>
  ));
  if (!count) return null;
  const moreProperties = editable.slice(directPropertyCount);
  const moreOpen = panel?.type === 'more' || panel?.type === 'properties';
  const selectedIds = new Set(ids);
  const hasSubItems = !!data.subItemsEnabled &&
    data.rows.some(({ parentRowId }) => !!parentRowId && selectedIds.has(parentRowId));
  return (
    <div className="qdb-table-bulk" data-table-bulk-selection>
      {contextMenu && <BulkContextMenu position={contextMenu} count={count} busy={busy} onMove={onMove}
        onDuplicate={canDuplicate ? duplicate : undefined} onTrash={() => open({ type: 'delete' })} />}
      <div className="qdb-table-bulk-controls" role="group" aria-label={t('dbx.bulk.selected', { count })}>
        <button
          type="button"
          className="qdb-table-bulk-count"
          aria-label={t('dbx.bulk.clearSelection')}
          title={t('dbx.bulk.clearSelection')}
          disabled={busy}
          onClick={onClear}
        >
          <span data-bulk-selection-count={count}>{t('dbx.bulk.selected', { count })}</span>
          <X size={14} />
        </button>
        <div className="qdb-table-bulk-properties">
          {propertyButtons(editable.slice(0, directPropertyCount))}
        </div>
        {onMove && <button type="button" aria-label={t('page.actions.move')} title={t('page.actions.move')}
          data-table-bulk-move="" disabled={busy} onClick={onMove}>
          <FolderInput size={16} />
        </button>}
        <button type="button" aria-label={t('dbx.deleteRow')} title={t('dbx.deleteRow')} disabled={busy}
          onClick={() => open({ type: 'delete' })}>
          <Trash2 size={16} />
        </button>
        {(moreProperties.length > 0 || canDuplicate) && (
          <button
            type="button"
            aria-label={t('dbx.bulk.more')}
            title={t('dbx.bulk.more')}
            aria-expanded={moreOpen}
            disabled={busy}
            onClick={() => open(moreOpen ? null : { type: 'more' })}
          >
            <Ellipsis size={18} />
          </button>
        )}
      </div>
      {moreOpen && (
        <div
          className="qdb-table-bulk-more"
          role="group"
          aria-label={t(panel.type === 'properties' ? 'dbx.property.edit' : 'dbx.bulk.more')}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !busy) {
              event.stopPropagation();
              open(null);
            }
          }}
        >
          {propertyButtons(panel.type === 'properties' ? editable : moreProperties)}
          {panel.type === 'more' && canDuplicate && (
            <button type="button" disabled={busy} onClick={duplicate}>
              <Copy size={16} />{t('dbx.duplicate')}
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => open(null)}>{t('dbx.cancel')}</button>
        </div>
      )}
      {selectedProperty && (
        <BulkPropertyEditor
          key={selectedProperty.id}
          property={selectedProperty}
          rows={rows}
          choices={choices(selectedProperty)}
          busy={busy}
          onUpload={onUpload}
          onCreateOption={onCreateOption ? (name) => onCreateOption(selectedProperty, name) : undefined}
          onCancel={() => open(null)}
          onApply={({ mode, value }) => {
            void mutate({ type: 'row.bulkUpdate', ids, cells: { [selectedProperty.id]: value }, mode });
          }}
        />
      )}
      {error && panel?.type !== 'delete' && <p className="qdb-table-bulk-error" role="alert">{error}</p>}
      {panel?.type === 'delete' && (
        <BulkTrashDialog
          count={count}
          hasSubItems={hasSubItems}
          busy={busy}
          error={error}
          onCancel={() => open(null)}
          onConfirm={() => { void mutate({ type: 'row.bulkDelete', ids }); }}
        />
      )}
    </div>
  );
}
