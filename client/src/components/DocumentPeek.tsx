import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowUpRight, X } from 'lucide-react';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import { ApiError, fetchPage, type Page } from '../lib/api';
import { pagePeekLocation, type PagePeekMode } from '../lib/pagePeek';
import { Editor } from './Editor';
import './document-peek.css';

const focusable = 'button:not([disabled]),a[href],input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[contenteditable="true"],[tabindex="0"]';
const editorPopups = 'dialog[open],:popover-open,.quilt-slash-menu,.quilt-context-menu,.quilt-mention-menu,.quilt-format-toolbar,.quilt-ai-prompt';

export function DocumentPeek({ workspaceId }: { workspaceId: string }) {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const pageId = params.get('peekPage');
  const mode = params.get('peekMode');
  if (!pageId || !/^[A-Za-z0-9_-]{1,120}$/.test(pageId) || (mode !== 'center' && mode !== 'side')) return null;
  return <DocumentPeekPanel key={`${workspaceId}:${pageId}`} pageId={pageId} mode={mode} workspaceId={workspaceId} />;
}

function DocumentPeekPanel({ pageId, mode, workspaceId }: { pageId: string; mode: PagePeekMode; workspaceId: string }) {
  const { t } = useI18n();
  const { theme, pages } = useAppContext();
  const location = useLocation();
  const navigate = useNavigate();
  const [documentPage, setDocumentPage] = useState<Page & { content: string }>();
  const [unavailable, setUnavailable] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const active = useRef(false);
  const closing = useRef(false);
  const flush = useRef<() => Promise<boolean>>(() => Promise.resolve(true));
  const registerFlush = useCallback((save: () => Promise<boolean>) => { flush.current = save; }, []);
  const centered = mode === 'center';
  const title = pages[pageId]?.title ?? documentPage?.title;
  const documentReady = documentPage?.type === 'doc' && !documentPage.wrappedKey;
  useEffect(() => {
    const controller = new AbortController();
    let sequence = 0;
    const load = async () => {
      const attempt = ++sequence;
      try {
        const page = await fetchPage(pageId, workspaceId, { signal: controller.signal, trackRevision: false });
        if (controller.signal.aborted || attempt !== sequence) return;
        setDocumentPage(page);
        setUnavailable(false);
      } catch (error) {
        if (!controller.signal.aborted && attempt === sequence) {
          if (error instanceof ApiError && [401, 403, 404].includes(error.status)) setDocumentPage(undefined);
          setUnavailable(true);
        }
      }
    };
    void load();
    const refreshPermissions = () => void load();
    window.addEventListener('quilt:page-permissions', refreshPermissions);
    return () => {
      controller.abort();
      window.removeEventListener('quilt:page-permissions', refreshPermissions);
    };
  }, [pageId, workspaceId]);
  useLayoutEffect(() => {
    active.current = true;
    const previous = document.activeElement;
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      active.current = false;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useLayoutEffect(() => {
    if (documentReady && document.activeElement === document.body) closeButton.current?.focus({ preventScroll: true });
  }, [documentReady]);
  const leave = useCallback(async (fullPage = false) => {
    if (closing.current) return;
    closing.current = true;
    setLeaving(true);
    setSaveFailed(false);
    try {
      const saved = await flush.current();
      if (!active.current) return;
      if (!saved) {
        setSaveFailed(true);
        return;
      }
      navigate(pagePeekLocation(location), { replace: true, preventScrollReset: true });
      if (fullPage && location.pathname !== `/${encodeURIComponent(pageId)}`)
        navigate(`/${encodeURIComponent(pageId)}`);
    } finally {
      closing.current = false;
      if (active.current) setLeaving(false);
    }
  }, [location, navigate, pageId]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.querySelector(editorPopups) ||
          document.querySelector('[data-related-row-preview]')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        void leave();
      } else if (centered && event.key === 'Tab') {
        const items = Array.from(panel.current?.querySelectorAll<HTMLElement>(focusable) ?? [])
          .filter((element) => element.getClientRects().length > 0);
        const index = items.indexOf(document.activeElement as HTMLElement);
        if (index === -1 || event.shiftKey && index === 0 || !event.shiftKey && index === items.length - 1) {
          event.preventDefault();
          (event.shiftKey ? items.at(-1) : items[0])?.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [centered, leave]);

  const navigation = <div className="page-peek-actions">
    <button ref={closeButton} type="button" aria-label={t('dbx.row.close')} disabled={leaving}
      onClick={() => void leave()}><X size={18} /></button>
    <button type="button" aria-label={t('dbx.row.openPage')} title={t('dbx.row.openPage')}
      disabled={!documentPage || leaving} onClick={() => void leave(true)}><ArrowUpRight size={17} /></button>
  </div>;
  return createPortal(
    <div className="qdb-row-overlay page-peek-overlay" data-mode={mode} data-theme={theme}
      onMouseDown={(event) => { if (event.target === event.currentTarget && centered) void leave(); }}>
      <aside ref={panel} className="qdb-row-detail page-peek-panel" role="dialog" aria-modal={centered}
        aria-label={title || t('common.untitled')} aria-busy={leaving}>
        {saveFailed && <p role="alert" className="page-peek-status">{t('editor.saveFailed')}</p>}
        <div className="page-peek-scroll">
          {documentReady ? <Editor pageId={pageId} preview={{ page: documentPage, navigation, registerFlush }} /> : <>
            <header className="qdb-row-header">{navigation}</header>
            <p className="page-peek-status" role={unavailable ? 'alert' : 'status'}>
              {unavailable ? t('app.pageNotFound') : documentPage ? t('dbx.row.openPage') : t('common.loading')}
            </p>
          </>}
        </div>
      </aside>
    </div>,
    document.body,
  );
}
