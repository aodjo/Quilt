import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n';
import './database-export-dialog.css';

const paperSizes = ['a4', 'a3', 'letter', 'legal', 'tabloid'] as const;
export type DatabaseExportPaperSize = (typeof paperSizes)[number];

export interface DatabaseExportOptions {
  format: 'markdown' | 'html' | 'pdf';
  scope: 'current' | 'default';
  includeSubpages: boolean;
  createFolders?: boolean;
  includeFiles?: boolean;
  includeComments?: boolean;
  pageSize?: DatabaseExportPaperSize;
  scalePercent?: number;
}

interface Props {
  actorId?: string;
  kind?: 'database' | 'document';
  supportsFolders?: boolean;
  onExport: (options: DatabaseExportOptions) => Promise<void>;
  onClose: () => void;
}

const compactQuery = '(max-width: 700px)';

function readPreference(key: string | undefined) {
  try {
    if (key) return localStorage.getItem(key);
  } catch {
    // Browser storage is optional.
  }
  return null;
}

function savePreference(key: string | undefined, value: string) {
  try {
    if (key) localStorage.setItem(key, value);
  } catch {
    // Browser storage is optional.
  }
}

export function DatabaseExportDialog({ actorId, kind = 'database', supportsFolders, onExport, onClose }: Props) {
  const { t, locale } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const formatField = useRef<HTMLSelectElement>(null);
  const submitting = useRef(false);
  const formatPreference = actorId ? `quilt.database-export-format.${actorId}` : undefined;
  const paperPreference = actorId ? `quilt.database-export-paper-size.${actorId}` : undefined;
  const defaultFolders = !/\bWindows\b/i.test(navigator.userAgent);
  const [format, setFormat] = useState<DatabaseExportOptions['format']>(() => {
    const preferred = readPreference(formatPreference);
    return preferred === 'html' || preferred === 'pdf' ? preferred : 'markdown';
  });
  const [scope, setScope] = useState<DatabaseExportOptions['scope']>('current');
  const [pageSize, setPageSize] = useState<DatabaseExportPaperSize>(() => {
    const preferred = readPreference(paperPreference);
    return paperSizes.find((size) => size === preferred) ?? (locale === 'en' ? 'letter' : 'a4');
  });
  const [scale, setScale] = useState('100');
  const [includeFiles, setIncludeFiles] = useState(true);
  const [includeComments, setIncludeComments] = useState(false);
  const [includeSubpages, setIncludeSubpages] = useState(false);
  const [createFolders, setCreateFolders] = useState(defaultFolders);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [compact, setCompact] = useState(() => window.matchMedia(compactQuery).matches);
  const pdf = format === 'pdf';
  const showContent = kind === 'document' || format !== 'markdown';
  const scalePercent = Number(scale);
  const invalidScale = pdf && !compact && !(scalePercent > 10 && scalePercent < 200);

  useEffect(() => {
    const media = window.matchMedia(compactQuery);
    const sync = () => setCompact(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const previous = document.activeElement;
    element.showModal();
    formatField.current?.focus();
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const submit = async () => {
    if (submitting.current || invalidScale) return;
    submitting.current = true;
    setPending(true);
    setError('');
    try {
      await onExport({
        format,
        scope: kind === 'database' && compact ? 'current' : scope,
        includeSubpages,
        ...(supportsFolders && (!pdf || includeSubpages) ? {
          createFolders: includeSubpages && (compact ? defaultFolders : createFolders),
        } : {}),
        ...(showContent ? { includeFiles: (kind === 'database' && compact) || includeFiles } : {}),
        ...(format === 'html' ? {
          includeComments: !compact && includeComments,
        } : {}),
        ...(pdf ? { pageSize, scalePercent: compact ? 100 : scalePercent } : {}),
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message
        : t(kind === 'database' ? 'dbx.exportDialog.failed' : 'page.exportDialog.failed'));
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
      data-page-export-kind={kind}
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        event.preventDefault();
        if (!submitting.current) onClose();
      }}
    >
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <h2 id={`${id}-title`}>{t(kind === 'database' ? 'dbx.exportDialog.title' : 'page.actions.export')}</h2>
        <div className="qdb-export-settings">
          <label className="qdb-export-row">
            <span>{t('dbx.exportDialog.format')}</span>
            <select
              ref={formatField}
              data-database-export-format=""
              value={format}
              disabled={pending}
              onChange={(event) => {
                const next = event.target.value;
                if (next !== 'markdown' && next !== 'html' && next !== 'pdf') return;
                setFormat(next);
                setError('');
                savePreference(formatPreference, next);
              }}
            >
              <option value="markdown">{t('dbx.exportDialog.markdownCsv')}</option>
              <option value="html">{t('dbx.exportDialog.html')}</option>
              <option value="pdf">{t('dbx.exportDialog.pdf')}</option>
            </select>
          </label>
          <label className={kind === 'database' ? 'qdb-export-row qdb-export-desktop' : 'qdb-export-row'}>
            <span>{t('dbx.exportDialog.views')}</span>
            <select
              data-database-export-scope=""
              value={scope}
              disabled={pending}
              onChange={(event) => setScope(event.target.value === 'default' ? 'default' : 'current')}
            >
              <option value="current">{t('dbx.exportDialog.current')}</option>
              <option value="default">{t('dbx.exportDialog.default')}</option>
            </select>
          </label>
          {showContent && (
            <label className={kind === 'database' ? 'qdb-export-row qdb-export-desktop' : 'qdb-export-row'}>
              <span>{t('dbx.exportDialog.content')}</span>
              <select
                data-database-export-content=""
                value={includeFiles ? 'everything' : 'no_files'}
                disabled={pending}
                onChange={(event) => setIncludeFiles(event.target.value !== 'no_files')}
              >
                <option value="everything">{t('dbx.exportDialog.everything')}</option>
                <option value="no_files">{t('dbx.exportDialog.noFiles')}</option>
              </select>
            </label>
          )}
          {pdf && (
            <label className="qdb-export-row">
              <span>{t('dbx.exportDialog.paperSize')}</span>
              <select
                data-database-export-page-size=""
                value={pageSize}
                disabled={pending}
                onChange={(event) => {
                  const next = paperSizes.find((size) => size === event.target.value);
                  if (!next) return;
                  setPageSize(next);
                  savePreference(paperPreference, next);
                }}
              >
                {paperSizes.map((size) => (
                  <option value={size} key={size}>{t(`dbx.exportDialog.paper.${size}`)}</option>
                ))}
              </select>
            </label>
          )}
          {pdf && (
            <label className="qdb-export-row qdb-export-desktop">
              <span>{t('dbx.exportDialog.scale')}</span>
              <input
                type="number"
                inputMode="decimal"
                step="any"
                data-database-export-scale=""
                value={scale}
                aria-invalid={invalidScale || undefined}
                aria-describedby={invalidScale ? `${id}-scale-error` : undefined}
                disabled={pending}
                onChange={(event) => setScale(event.target.value)}
              />
            </label>
          )}
          <label className="qdb-export-row">
            <span>{t('dbx.exportDialog.subpages')}</span>
            <input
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
          {format === 'html' && (
            <label className="qdb-export-row qdb-export-desktop">
              <span>{t('dbx.exportDialog.comments')}</span>
              <input
                type="checkbox"
                data-database-export-comments=""
                checked={includeComments}
                disabled={pending}
                onChange={(event) => setIncludeComments(event.target.checked)}
              />
            </label>
          )}
        </div>
        {invalidScale && <p className="qdb-export-error" id={`${id}-scale-error`}>{t('dbx.exportDialog.invalidScale')}</p>}
        {error && <p className="qdb-export-error" role="alert">{error}</p>}
        <footer>
          {pending && <span className="qdb-export-status" role="status">{t('dbx.exportDialog.exporting')}</span>}
          <button type="button" onClick={onClose} disabled={pending}>{t('dbx.cancel')}</button>
          <button type="submit" className="qdb-export-confirm" data-database-export-confirm="" disabled={pending || invalidScale}>
            {t('dbx.exportDialog.export')}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
