import { useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, X } from 'lucide-react';
import type {
  DbData,
  DbOption,
  DbProperty,
  DbRow,
  DbValue,
} from '../../../../worker/src/lib/database-types';
import * as api from '../../lib/api';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import { useCollaboration } from '../../hooks/useCollaboration';
import { QuiltEditor, isParseError, parseContent, serializeBlocks } from '../../lib/editor';
import type { Block } from '../../lib/editor';
import type { CollaborationClient } from '../../lib/editor/collaboration';
import { ReadOnlyBlocks } from '../PublishedPage';
import { CellEditor } from './CellValue';
import type { CellChoice } from './CellValue';
import './row-detail.css';

export interface RowDetailProps {
  databaseId: string;
  row: DbRow;
  data: DbData;
  readOnly: boolean;
  publicLink?: boolean;
  theme: 'light' | 'dark';
  choices?: Record<string, CellChoice[]>;
  onChange: (propertyId: string, value: DbValue) => void;
  onUpload?: (files: File[]) => Promise<string[]>;
  onCreateOption?: (property: DbProperty, name: string) => Promise<DbOption>;
  onClose: () => void;
  onOpenPage?: (pageId: string) => void;
}
const DERIVED = new Set([
  'formula',
  'rollup',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
]);
const EDITOR_POPUPS =
  '.quilt-slash-menu,.quilt-context-menu,.quilt-mention-menu,.quilt-format-toolbar,.quilt-ai-prompt,dialog[open],.qdb-cell-popover:popover-open';
const noopFlush = () => Promise.resolve(true);

function RowTitle({
  property,
  value,
  readOnly,
  onChange,
}: {
  property: DbProperty;
  value: string;
  readOnly: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState({ editing: false, text: '', dirty: false });
  const input = useRef<HTMLTextAreaElement>(null),
    composing = useRef(false),
    cancelled = useRef(false);
  useLayoutEffect(() => {
    const element = input.current;
    if (!element || !draft.editing || readOnly) return;
    const fit = () => {
      element.style.height = 'auto';
      element.style.height = `${element.scrollHeight}px`;
    };
    fit();
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width !== element.clientWidth) {
        width = element.clientWidth;
        fit();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [draft.editing, draft.text, readOnly]);
  useEffect(() => {
    if (draft.editing) input.current?.select();
  }, [draft.editing]);
  if (!draft.editing || readOnly)
    return (
      <h1
        className="qdb-row-title"
        onClick={
          readOnly
            ? undefined
            : () => {
                cancelled.current = false;
                setDraft({ editing: true, text: value, dirty: false });
              }
        }
      >
        {value || t('common.untitled')}
      </h1>
    );
  return (
    <textarea
      ref={input}
      rows={1}
      className="qdb-row-title qdb-row-title-input"
      aria-label={property.name}
      maxLength={1000}
      value={draft.text}
      placeholder={t('common.untitled')}
      onChange={(event) => setDraft({ editing: true, text: event.target.value, dirty: true })}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
      }}
      onBlur={() => {
        if (!cancelled.current && draft.dirty && draft.text !== value) onChange(draft.text);
        cancelled.current = false;
        setDraft({ editing: false, text: '', dirty: false });
      }}
      onKeyDown={(event) => {
        if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.blur();
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancelled.current = true;
          event.currentTarget.blur();
        }
      }}
    />
  );
}

function BodyEditor({
  blocks,
  client,
  theme,
  onBaseline,
  onChange,
}: {
  blocks: Block[];
  client: CollaborationClient | null;
  theme: 'light' | 'dark';
  onBaseline: (content: string) => void;
  onChange: (blocks: Block[]) => void;
}) {
  const { pages } = useAppContext();
  const initial = useRef(true);
  return (
    <QuiltEditor
      initialBlocks={blocks}
      collaboration={client ?? undefined}
      theme={theme}
      mentionPages={Object.values(pages).map((page) => ({
        id: page.id,
        title: page.title,
        icon: page.icon,
      }))}
      onChange={(value) => {
        if (initial.current) {
          initial.current = false;
          onBaseline(serializeBlocks(value));
          return;
        }
        onChange(value);
      }}
    />
  );
}

function RowBody({
  pageId,
  publicLink,
  readOnly,
  theme,
  registerFlush,
}: {
  pageId: string;
  publicLink: boolean;
  readOnly: boolean;
  theme: 'light' | 'dark';
  registerFlush: (flush: () => Promise<boolean>) => void;
}) {
  const { t, locale } = useI18n();
  const workspaceId = api.getWorkspaceId();
  const collaboration = useCollaboration(pageId, true, publicLink);
  const [page, setPage] = useState<{
    content: string;
    generation: number;
    permission?: api.PagePermission;
  } | null>(null);
  const [loadError, setLoadError] = useState(''),
    [blocked, setBlocked] = useState(false),
    [saveError, setSaveError] = useState(''),
    [saving, setSaving] = useState(false),
    [retry, setRetry] = useState(0);
  const body = useRef<HTMLDivElement>(null),
    mounted = useRef(false),
    mode = useRef(collaboration.mode),
    writable = useRef(false);
  const pending = useRef<string | null>(null),
    canonical = useRef<string | null>(null),
    etag = useRef<string | null>(null),
    raw = useRef<string | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined),
    inFlight = useRef<Promise<boolean> | null>(null);
  const permission = collaboration.state?.permission ?? page?.permission;
  const effectiveReadOnly =
    readOnly ||
    blocked ||
    !!collaboration.state?.error ||
    permission === 'view' ||
    permission === 'comment';
  const pageContent = page?.content;
  const blocks = useMemo(
    () => (pageContent === undefined ? null : parseContent(pageContent)),
    [pageContent],
  );
  const malformed = !!blocks && isParseError(blocks);
  useEffect(() => {
    mode.current = collaboration.mode;
  }, [collaboration.mode]);
  useEffect(() => {
    writable.current = !effectiveReadOnly && !malformed;
  }, [effectiveReadOnly, malformed]);

  const headers = useCallback(() => {
    const result: Record<string, string> = { 'x-app-locale': locale, 'accept-language': locale };
    if (publicLink) result['X-Link-Page-Id'] = pageId;
    else if (workspaceId) result['X-Workspace-Id'] = workspaceId;
    return result;
  }, [locale, publicLink, pageId, workspaceId]);
  const flush = useCallback((): Promise<boolean> => {
    clearTimeout(saveTimer.current);
    if (mode.current !== 'legacy') return Promise.resolve(true);
    if (inFlight.current) return inFlight.current;
    if (pending.current === null) return Promise.resolve(true);
    if (!writable.current) return Promise.resolve(true);
    const operation = (async () => {
      if (mounted.current) {
        setSaving(true);
        setSaveError('');
      }
      try {
        while (pending.current !== null) {
          if (!writable.current) return false;
          const content = pending.current;
          pending.current = null;
          try {
            const payload = JSON.stringify({ content });
            const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/content`, {
              method: 'PUT',
              credentials: 'include',
              keepalive: new Blob([payload]).size < 60000,
              headers: {
                ...headers(),
                'Content-Type': 'application/json',
                ...(etag.current ? { 'If-Match': etag.current } : {}),
              },
              body: payload,
            });
            if (!response.ok) {
              if ([401, 403, 404].includes(response.status)) writable.current = false;
              throw new Error(
                t(response.status === 409 ? 'dbx.row.conflict' : 'dbx.row.saveFailed'),
              );
            }
            etag.current = response.headers.get('ETag') ?? etag.current;
            raw.current = content;
            canonical.current = content;
          } catch (cause) {
            if (pending.current === null) pending.current = content;
            if (mounted.current)
              setSaveError(cause instanceof Error ? cause.message : t('dbx.row.saveFailed'));
            return false;
          }
        }
        return true;
      } finally {
        inFlight.current = null;
        if (mounted.current) setSaving(false);
      }
    })();
    inFlight.current = operation;
    return operation;
  }, [headers, pageId, t]);
  useEffect(() => {
    mounted.current = true;
    registerFlush(flush);
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (
        mode.current === 'legacy' &&
        writable.current &&
        (pending.current !== null || inFlight.current)
      ) {
        void flush();
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      mounted.current = false;
      clearTimeout(saveTimer.current);
      void flush();
      registerFlush(noopFlush);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [flush, registerFlush]);
  useEffect(() => {
    let active = true,
      fetching = false;
    const controller = new AbortController();
    const refresh = async () => {
      if (fetching) return;
      fetching = true;
      try {
        const response = await fetch(
          publicLink
            ? `/api/link-pages/${encodeURIComponent(pageId)}`
            : `/api/pages/${encodeURIComponent(pageId)}`,
          {
            credentials: 'include',
            cache: 'no-store',
            headers: headers(),
            signal: controller.signal,
          },
        );
        if (!active) return;
        if ([401, 403, 404].includes(response.status)) {
          writable.current = false;
          setBlocked(true);
          setLoadError(t('dbx.row.unavailable'));
          return;
        }
        if (!response.ok) throw new Error(t('dbx.row.loadFailed'));
        const result = (await response.json()) as {
          type?: string;
          wrappedKey?: string | null;
          content?: unknown;
          permission?: api.PagePermission;
        };
        if (!active) return;
        if (result.type !== 'doc' || result.wrappedKey || typeof result.content !== 'string')
          throw new Error(t('dbx.row.invalidBody'));
        setBlocked(false);
        setLoadError('');
        const content = result.content;
        const canAdopt =
          raw.current === null ||
          (mode.current === 'legacy' &&
            pending.current === null &&
            !inFlight.current &&
            !body.current?.contains(document.activeElement));
        if (canAdopt) {
          etag.current = response.headers.get('ETag');
          raw.current = content;
        }
        setPage((current) =>
          !current
            ? { content, generation: 0, permission: result.permission }
            : {
                content: canAdopt ? content : current.content,
                generation:
                  canAdopt && current.content !== content
                    ? current.generation + 1
                    : current.generation,
                permission: result.permission,
              },
        );
      } catch (cause) {
        if (active) setLoadError(cause instanceof Error ? cause.message : t('dbx.row.loadFailed'));
      } finally {
        fetching = false;
      }
    };
    void refresh();
    const interval = setInterval(() => void refresh(), 2000);
    window.addEventListener('quilt:page-permissions', refresh);
    return () => {
      active = false;
      controller.abort();
      clearInterval(interval);
      window.removeEventListener('quilt:page-permissions', refresh);
    };
  }, [headers, pageId, publicLink, retry, t]);
  const changed = (value: Block[]) => {
    if (collaboration.mode !== 'legacy' || effectiveReadOnly || malformed) return;
    const content = serializeBlocks(value);
    if (content === canonical.current && !inFlight.current) {
      pending.current = null;
      clearTimeout(saveTimer.current);
      return;
    }
    pending.current = content;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void flush(), 500);
  };
  const reloadServerVersion = () => {
    if (inFlight.current) return;
    clearTimeout(saveTimer.current);
    pending.current = null;
    canonical.current = null;
    raw.current = null;
    etag.current = null;
    setPage(null);
    setSaveError('');
    setLoadError('');
    setBlocked(false);
    setRetry((value) => value + 1);
  };
  const connecting =
    !page ||
    collaboration.mode === 'checking' ||
    (collaboration.mode === 'live' && !collaboration.state?.synced);
  const status = blocked
    ? t('dbx.row.unavailable')
    : loadError
      ? t('dbx.row.loadFailed')
      : collaboration.state?.error || saveError
        ? t('dbx.row.saveIssue')
        : saving || collaboration.state?.pending
          ? t('dbx.row.saving')
          : connecting
            ? t('dbx.row.connecting')
            : t('dbx.row.saved');
  return (
    <section className="qdb-row-document" aria-label={t('dbx.row.body')}>
      <div className="qdb-row-body-status" role="status">
        {status}
      </div>
      {loadError && (
        <div className="qdb-row-error" role="alert">
          {loadError}
          <button type="button" onClick={() => setRetry((value) => value + 1)}>
            {t('dbx.row.retry')}
          </button>
        </div>
      )}
      {saveError && (
        <div className="qdb-row-error" role="alert">
          {saveError}
          <button type="button" onClick={() => void flush()}>
            {t('dbx.row.retry')}
          </button>
          <button type="button" disabled={saving} onClick={reloadServerVersion}>
            {t('dbx.row.reloadServer')}
          </button>
          <p>{t('dbx.row.reloadHelp')}</p>
        </div>
      )}
      {collaboration.state?.error && (
        <p className="qdb-row-error" role="alert">
          {t('dbx.row.accessChanged')}
        </p>
      )}
      <div ref={body} className="qdb-row-body">
        {blocked ? null : !page || !blocks ? (
          <p>{t('common.loading')}</p>
        ) : malformed ? (
          <>
            <p className="qdb-row-error">{t('dbx.row.invalidBody')}</p>
            <pre>{page.content}</pre>
          </>
        ) : connecting && !collaboration.state?.error ? (
          <p>{t('dbx.row.connecting')}</p>
        ) : effectiveReadOnly ? (
          <ReadOnlyBlocks blocks={blocks} collaboration={collaboration.client} />
        ) : (
          <BodyEditor
            key={`${pageId}:${collaboration.mode}:${page.generation}`}
            blocks={blocks}
            client={collaboration.client}
            theme={theme}
            onBaseline={(content) => {
              if (pending.current === null && !inFlight.current) canonical.current = content;
            }}
            onChange={changed}
          />
        )}
      </div>
    </section>
  );
}

function RowPanel({
  databaseId,
  row,
  data,
  readOnly,
  publicLink = false,
  theme,
  choices = {},
  onChange,
  onUpload,
  onCreateOption,
  onClose,
  onOpenPage,
}: RowDetailProps) {
  const { t } = useI18n();
  const panel = useRef<HTMLElement>(null),
    overlay = useRef<HTMLDivElement>(null),
    animations = useRef<Animation[]>([]);
  const closeButton = useRef<HTMLButtonElement>(null),
    origin = useRef(document.activeElement as HTMLElement | null),
    active = useRef(true),
    closingRef = useRef(false);
  const flush = useRef<() => Promise<boolean>>(noopFlush);
  const [closing, setClosing] = useState(false),
    [exiting, setExiting] = useState(false),
    [retry, setRetry] = useState(0);
  const requestKey = `${databaseId}:${row.id}:${retry}`;
  const [materialized, setMaterialized] = useState<{
    key: string;
    pageId?: string;
    error?: string;
  } | null>(null);
  const current = materialized?.key === requestKey ? materialized : null;
  const titleProperty = data.schema.properties.find((property) => property.type === 'title');
  const title = titleProperty ? String(row.cells[titleProperty.id] ?? '') : '';
  const registerFlush = useCallback((callback: () => Promise<boolean>) => {
    flush.current = callback;
  }, []);
  useLayoutEffect(() => {
    if (
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches &&
      panel.current &&
      overlay.current
    ) {
      animations.current = [
        panel.current.animate([{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }], {
          duration: 240,
          easing: 'cubic-bezier(.22,1,.36,1)',
        }),
        overlay.current.animate(
          [{ backgroundColor: 'rgba(0,0,0,0)' }, { backgroundColor: 'rgba(0,0,0,.2)' }],
          { duration: 200, easing: 'ease-out' },
        ),
      ];
    }
    return () => {
      animations.current.forEach((animation) => animation.cancel());
    };
  }, []);
  const requestClose = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    try {
      if (!(await flush.current()) || !active.current) return;
      setExiting(true);
      if (
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches &&
        panel.current &&
        overlay.current
      ) {
        const transform = getComputedStyle(panel.current).transform,
          backgroundColor = getComputedStyle(overlay.current).backgroundColor;
        animations.current.forEach((animation) => animation.cancel());
        animations.current = [
          panel.current.animate([{ transform }, { transform: 'translateX(100%)' }], {
            duration: 180,
            easing: 'cubic-bezier(.4,0,1,1)',
            fill: 'forwards',
          }),
          overlay.current.animate([{ backgroundColor }, { backgroundColor: 'rgba(0,0,0,0)' }], {
            duration: 180,
            easing: 'ease-in',
            fill: 'forwards',
          }),
        ];
        await Promise.allSettled(animations.current.map((animation) => animation.finished));
      }
      if (active.current) onClose();
    } finally {
      closingRef.current = false;
      if (active.current) setClosing(false);
    }
  }, [onClose]);
  useEffect(() => {
    active.current = true;
    const previous = origin.current;
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      active.current = false;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    let live = true;
    void api
      .databaseRowPage(databaseId, row.id)
      .then((result) => {
        if (live) setMaterialized({ key: requestKey, pageId: result.pageId });
      })
      .catch((cause) => {
        if (live)
          setMaterialized({
            key: requestKey,
            error: cause instanceof Error ? cause.message : t('dbx.row.loadFailed'),
          });
      });
    return () => {
      live = false;
    };
  }, [databaseId, row.id, requestKey, t]);
  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        document.querySelector(EDITOR_POPUPS)
      )
        return;
      if (event.key === 'Escape') {
        event.preventDefault();
        void requestClose();
      }
      if (event.key !== 'Tab' || !panel.current?.contains(event.target as Node)) return;
      const elements = Array.from(
        panel.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]),a[href],input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[contenteditable="true"],[tabindex="0"]',
        ),
      ).filter((element) => !!element.getClientRects().length);
      const first = elements[0],
        last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', keyboard);
    return () => document.removeEventListener('keydown', keyboard);
  }, [requestClose]);
  return createPortal(
    <div
      ref={overlay}
      className="qdb-row-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) void requestClose();
      }}
    >
      <aside
        ref={panel}
        className="qdb-row-detail"
        role="dialog"
        aria-label={t('dbx.row.detail')}
        aria-modal="false"
        aria-busy={closing}
        inert={exiting}
        data-theme={theme}
      >
        <header className="qdb-row-header">
          <button
            ref={closeButton}
            type="button"
            disabled={closing}
            aria-label={t('dbx.row.close')}
            onClick={() => void requestClose()}
          >
            <X size={18} />
          </button>
          <span>{data.title || t('common.untitled')}</span>
          <button
            type="button"
            disabled={!current?.pageId || closing}
            onClick={() => {
              void flush.current().then((saved) => {
                if (saved && current?.pageId) {
                  if (onOpenPage) onOpenPage(current.pageId);
                  else window.location.href = `${publicLink ? '/l' : ''}/${current.pageId}`;
                }
              });
            }}
          >
            <ArrowUpRight size={15} />
            {t('dbx.row.openPage')}
          </button>
        </header>
        <div className="qdb-row-scroll">
          {titleProperty ? (
            <RowTitle
              property={titleProperty}
              value={title}
              readOnly={readOnly}
              onChange={(value) => onChange(titleProperty.id, value)}
            />
          ) : (
            <h1 className="qdb-row-title">{t('common.untitled')}</h1>
          )}
          <div className="qdb-row-properties" aria-label={t('dbx.row.properties')}>
            {data.schema.properties
              .filter((property) => property.type !== 'title')
              .map((property) => (
                <div key={property.id} className="qdb-row-property">
                  <span className="qdb-row-property-name">{property.name}</span>
                  <div className="qdb-row-property-value">
                    <CellEditor
                      property={property}
                      value={
                        DERIVED.has(property.type)
                          ? (data.computed?.[row.id]?.[property.id] ?? null)
                          : row.cells[property.id]
                      }
                      error={data.errors?.[row.id]?.[property.id]}
                      choices={choices[property.id]}
                      readOnly={readOnly}
                      onChange={(value) => onChange(property.id, value)}
                      onUpload={onUpload}
                      onCreateOption={
                        onCreateOption ? (name) => onCreateOption(property, name) : undefined
                      }
                    />
                  </div>
                </div>
              ))}
          </div>
          {current?.error ? (
            <div className="qdb-row-error" role="alert">
              {current.error}
              <button type="button" onClick={() => setRetry((value) => value + 1)}>
                {t('dbx.row.retry')}
              </button>
            </div>
          ) : current?.pageId ? (
            <RowBody
              key={current.pageId}
              pageId={current.pageId}
              publicLink={publicLink}
              readOnly={readOnly}
              theme={theme}
              registerFlush={registerFlush}
            />
          ) : (
            <p className="qdb-row-loading" role="status">
              {t('common.loading')}
            </p>
          )}
        </div>
      </aside>
    </div>,
    document.body,
  );
}

export function RowDetail(props: RowDetailProps) {
  return <RowPanel key={`${props.databaseId}:${props.row.id}`} {...props} />;
}
