import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n';
import './database-export-dialog.css';

export interface DatabaseExportOptions {
  scope: 'current' | 'default';
  includeSubpages: boolean;
  createFolders?: boolean;
}

interface Props {
  supportsFolders?: boolean;
  onExport: (options: DatabaseExportOptions) => Promise<void>;
  onClose: () => void;
}

const compactQuery = '(max-width: 700px)';

export function DatabaseExportDialog({ supportsFolders, onExport, onClose }: Props) {
  const { t } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const view = useRef<HTMLSelectElement>(null);
  const subpages = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const defaultFolders = !/\bWindows\b/i.test(navigator.userAgent);
  const [scope, setScope] = useState<DatabaseExportOptions['scope']>('current');
  const [includeSubpages, setIncludeSubpages] = useState(false);
  const [createFolders, setCreateFolders] = useState(defaultFolders);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const previous = document.activeElement;
    element.showModal();
    const initial = window.matchMedia(compactQuery).matches ? subpages.current : view.current;
    initial?.focus();
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const submit = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError('');
    try {
      const compact = window.matchMedia(compactQuery).matches;
      await onExport({
        scope: compact ? 'current' : scope,
        includeSubpages,
        ...(supportsFolders ? { createFolders: includeSubpages && (compact ? defaultFolders : createFolders) } : {}),
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : t('dbx.exportDialog.failed'));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };

  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-export-dialog"
      data-database-export-dialog=""
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        event.preventDefault();
        if (!submitting.current) onClose();
      }}
    >
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <h2 id={`${id}-title`}>{t('dbx.exportDialog.title')}</h2>
        <div className="qdb-export-settings">
          <div className="qdb-export-row">
            <span>{t('dbx.exportDialog.format')}</span>
            <span className="qdb-export-format">{t('dbx.exportDialog.markdownCsv')}</span>
          </div>
          <label className="qdb-export-row qdb-export-desktop">
            <span>{t('dbx.exportDialog.views')}</span>
            <select
              ref={view}
              data-database-export-scope=""
              value={scope}
              disabled={pending}
              onChange={(event) => setScope(event.target.value === 'default' ? 'default' : 'current')}
            >
              <option value="current">{t('dbx.exportDialog.current')}</option>
              <option value="default">{t('dbx.exportDialog.default')}</option>
            </select>
          </label>
          <label className="qdb-export-row">
            <span>{t('dbx.exportDialog.subpages')}</span>
            <input
              ref={subpages}
              type="checkbox"
              data-database-export-subpages=""
              checked={includeSubpages}
              disabled={pending}
              onChange={(event) => setIncludeSubpages(event.target.checked)}
            />
          </label>
          {supportsFolders && (
            <label className="qdb-export-row qdb-export-desktop">
              <span>{t('dbx.exportDialog.folders')}</span>
              <input
                type="checkbox"
                data-database-export-folders=""
                checked={createFolders}
                disabled={!includeSubpages || pending}
                onChange={(event) => setCreateFolders(event.target.checked)}
              />
            </label>
          )}
        </div>
        {error && <p className="qdb-export-error" role="alert">{error}</p>}
        <footer>
          {pending && <span className="qdb-export-status" role="status">{t('dbx.exportDialog.exporting')}</span>}
          <button type="button" onClick={onClose} disabled={pending}>{t('dbx.cancel')}</button>
          <button type="submit" className="qdb-export-confirm" data-database-export-confirm="" disabled={pending}>
            {t('dbx.exportDialog.export')}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
