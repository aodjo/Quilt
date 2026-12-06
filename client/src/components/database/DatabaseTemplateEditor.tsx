import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { DbData, DbTemplate, DbValue } from '../../../../worker/src/lib/database-types';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import { isParseError, parseContent, QuiltEditor, serializeBlocks } from '../../lib/editor';
import type { CellChoice } from './CellValue';
import { RowProperties } from './RowProperties';
import './database-template-editor.css';

interface Props {
  data: DbData;
  template: DbTemplate;
  creating: boolean;
  choices?: Record<string, CellChoice[]>;
  theme?: 'light' | 'dark';
  onSave: (template: DbTemplate) => Promise<unknown>;
  onClose: () => void;
  onUpload?: (files: File[]) => Promise<string[]>;
}

const COMPUTED = new Set([
  'formula',
  'rollup',
  'unique_id',
  'button',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
]);
const FOCUSABLE =
  'button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),a[href],[contenteditable="true"],[tabindex="0"]';

export function DatabaseTemplateEditor({
  data,
  template,
  creating,
  choices,
  theme,
  onSave,
  onClose,
  onUpload,
}: Props) {
  const { t } = useI18n();
  const app = useAppContext();
  const [name, setName] = useState(template.name);
  const [cells, setCells] = useState(template.cells);
  const [blocks] = useState(() => parseContent(template.content));
  const [saving, setSaving] = useState(false);
  const [uploads, setUploads] = useState(0);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const body = useRef(template.content);
  const inFlight = useRef(false);
  const invalidBody = isParseError(blocks);
  const busy = saving || uploads > 0;
  const label = t(creating ? 'dbx.templates.new' : 'dbx.templates.edit');
  const title = data.schema.properties.find(({ type }) => type === 'title');
  const editableProperties = data.schema.properties.filter(({ type }) => !COMPUTED.has(type));

  useLayoutEffect(() => {
    const opener = document.activeElement;
    const background = document.getElementById('root');
    const wasInert = background?.inert ?? false;
    if (background) background.inert = true;
    nameInput.current?.focus();
    return () => {
      if (background) background.inert = wasInert;
      if (opener instanceof HTMLElement && opener.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, []);

  const updateCell = (id: string, value: DbValue) => {
    setCells((current) => ({ ...current, [id]: value }));
  };
  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed || invalidBody || inFlight.current || busy) return;
    // A numeric cell can still hold an invalid draft after leaving the field.
    const invalidCell = dialog.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (invalidCell) {
      invalidCell.focus();
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setError('');
    try {
      const validIds = new Set(editableProperties.map(({ id }) => id));
      await onSave({
        id: template.id,
        name: trimmed,
        cells: Object.fromEntries(Object.entries(cells).filter(([id]) => validIds.has(id))),
        content: body.current,
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
      setSaving(false);
    } finally {
      inFlight.current = false;
    }
  };

  const keyboard = (event: KeyboardEvent<HTMLElement>) => {
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      !dialog.current?.contains(event.target as Node)
    )
      return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (element) =>
        element.tabIndex >= 0 && !element.closest('[inert]') && element.getClientRects().length > 0,
    );
    const first = focusable[0];
    const last = focusable.at(-1);
    if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  };

  return createPortal(
    <div className="qdb-template-overlay" data-theme={theme ?? app.theme}>
      <section
        ref={dialog}
        className="qdb-settings qdb-row-detail qdb-template-editor"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-busy={busy}
        onKeyDown={keyboard}
      >
        <header>
          <h2>{label}</h2>
          <button type="button" aria-label={t('dbx.close')} disabled={busy} onClick={onClose}>
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <div className="qdb-template-content" inert={saving}>
          <label className="qdb-template-field">
            {t('dbx.templates.name')}
            <input
              ref={nameInput}
              value={name}
              maxLength={200}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          {title && (
            <label className="qdb-template-field">
              {title.name}
              <input
                value={String(cells[title.id] ?? '')}
                placeholder={cells[title.id] === undefined ? name : undefined}
                maxLength={1000}
                onChange={(event) => updateCell(title.id, event.target.value)}
              />
            </label>
          )}
          <RowProperties
            data={{ ...data, schema: { properties: editableProperties } }}
            row={{ id: template.id, cells, createdAt: '', updatedAt: '' }}
            readOnly={saving}
            applyVisibility={false}
            choices={choices}
            onChange={updateCell}
            onUpload={
              onUpload &&
              (async (files) => {
                setUploads((count) => count + 1);
                try {
                  return await onUpload(files);
                } finally {
                  setUploads((count) => count - 1);
                }
              })
            }
          />
          <section className="qdb-template-body" aria-label={t('dbx.templates.body')}>
            <h3>{t('dbx.templates.body')}</h3>
            {invalidBody ? (
              <p role="alert">{t('dbx.row.invalidBody')}</p>
            ) : (
              <QuiltEditor
                initialBlocks={blocks}
                theme={theme ?? app.theme}
                mentionPages={Object.values(app.pages).map(({ id, title, icon }) => ({
                  id,
                  title,
                  icon,
                }))}
                onChange={(next) => {
                  body.current = serializeBlocks(next);
                }}
              />
            )}
          </section>
        </div>
        {error && (
          <p className="qdb-template-error" role="alert">
            {error}
          </p>
        )}
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>
            {t('dbx.cancel')}
          </button>
          <button
            type="button"
            className="qdb-primary"
            disabled={busy || !name.trim() || invalidBody}
            onClick={() => void save()}
          >
            {t(saving ? 'dbx.saving' : 'dbx.save')}
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
