import { useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { DatabasePeekOrder } from './useDatabasePeekOrder';
import { Archive, ArrowUpRight, ChartNoAxesColumn, FolderInput, X } from 'lucide-react';
import type {
  DbData,
  DbOption,
  DbProperty,
  DbRow,
  DbRowLayoutTab,
  DbRowPageOptions,
  DbRowPropertyModuleOperation,
  DbRowPropertyMovePosition,
  DbRowPropertyPlacement,
  DbRowPropertySectionOperation,
  DbRowPropertyVisibility,
  DbValue,
} from '../../../../worker/src/lib/database-types';
import * as api from '../../lib/api';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import { useCollaboration } from '../../hooks/useCollaboration';
import { usePageArchive } from '../../hooks/usePageArchive';
import { usePageViewRecording } from '../../hooks/usePageViewRecording';
import { QuiltEditor, isParseError, parseContent, serializeBlocks } from '../../lib/editor';
import type { Block } from '../../lib/editor';
import type { CollaborationClient } from '../../lib/editor/collaboration';
import { ReadOnlyBlocks } from '../PublishedPage';
import { PageActionMenu, type PageActionMenuItem } from '../PageActionMenu';
import { PageArchiveBanner } from '../PageArchiveBanner';
import { PageAnalyticsDialog } from '../PageAnalytics';
import type { CellChoice, ChangeOptionColor, CreateRelationPage, UpdateRelationDisplay } from './CellValue';
import { RowChildPageLinks } from './RowChildPageLinks';
import { RowLayoutTabs } from './RowLayoutTabs';
import { RowCommentScope, RowPageDiscussion } from './RowComments';
import { RowProperties } from './RowProperties';
import { RowDependencyLinks } from './RowDependencyLinks';
import type { RunDatabaseButton } from './DatabaseButtonCell';
import { SubItemRowLinks } from './SubItemRowLinks';
import './row-detail.css';

interface RowDetailContentProps {
  row: DbRow;
  data: DbData;
  readOnly: boolean;
  publicLink?: boolean;
  commentUser?: api.User;
  snapshotRow?: boolean;
  materializeOnOpen?: boolean;
  relatedPreview?: boolean;
  errorMessage?: string;
  renderLinkedView?: (tab: DbRowLayoutTab) => ReactNode;
  theme: 'light' | 'dark';
  mode: 'side' | 'center';
  choices?: Record<string, CellChoice[]>;
  onChange: (propertyId: string, value: DbValue) => void | Promise<unknown>;
  onRunButton?: RunDatabaseButton;
  onUpload?: (files: File[]) => Promise<string[]>;
  onCreateOption?: (property: DbProperty, name: string) => Promise<DbOption>;
  onEditStatusProperty?: (property: DbProperty) => void;
  onChangeOptionColor?: ChangeOptionColor;
  onDuplicateProperty?: (propertyId: string) => Promise<unknown>;
  onVisibilityChange?: (propertyId: string, visibility: DbRowPropertyVisibility) => Promise<unknown>;
  onMoveProperty?: (propertyId: string, targetId: string, position: DbRowPropertyMovePosition, scope?: 'pinned' | 'section') => Promise<unknown>;
  onPinProperty?: (propertyId: string, pinned: boolean) => Promise<unknown>;
  onPropertySectionChange?: (operation: DbRowPropertySectionOperation) => Promise<unknown>;
  onPropertyPlacementChange?: (placement: DbRowPropertyPlacement) => Promise<unknown>;
  onRowPageOptionsChange?: (patch: DbRowPageOptions) => Promise<unknown>;
  onRowPageWidthChange?: (rowFullWidth: boolean | null) => Promise<unknown>;
  onPropertyModuleChange?: (operation: DbRowPropertyModuleOperation) => Promise<unknown>;
  onResetRowLayout?: () => Promise<unknown>;
  onClose: () => void;
  onOpenPage?: (pageId: string) => void;
  peekNavigation?: { order: RefObject<DatabasePeekOrder | undefined>; open: (row: DbRow) => void };
  onMove?: () => void;
  onOpenRelatedRow?: (row: DbRow) => void;
  onOpenRelatedPage?: (property: DbProperty, rowId: string) => void;
  onUpdateRelationDisplay?: UpdateRelationDisplay;
  onCreateRelationPage?: CreateRelationPage;
  onDependencyChange?: (predecessorId: string, successorId: string, enabled: boolean) => Promise<unknown>;
  onAddSubItem?: (row: DbRow) => void;
  onSetParent?: (row: DbRow) => void;
  registerNavigationFlush?: (flush: (() => Promise<boolean>) | null) => void;
}

export type RowDetailProps = RowDetailContentProps & (
  | { databaseId: string; published?: false; publishedBody?: never; publicationSlug?: never }
  | { databaseId?: never; published: true; publishedBody?: ReactNode; publicationSlug?: string }
);
const EDITOR_POPUPS =
  '.quilt-slash-menu,.quilt-context-menu,.quilt-mention-menu,.quilt-format-toolbar,.quilt-ai-prompt,dialog[open],.qdb-cell-popover:popover-open,.qdb-row-visibility-popover:popover-open,.qdb-row-property-menu:popover-open,[data-page-action-menu]:popover-open';
const noopFlush = () => Promise.resolve(true);
type RowDiscussionAccess = { pageId: string; permission?: api.PagePermission; visitor?: api.User };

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
  reportDiscussionAccess,
}: {
  pageId: string;
  publicLink: boolean;
  readOnly: boolean;
  theme: 'light' | 'dark';
  registerFlush: (flush: () => Promise<boolean>) => void;
  reportDiscussionAccess: (access: RowDiscussionAccess) => void;
}) {
  const { t, locale } = useI18n();
  const workspaceId = api.getWorkspaceId();
  const collaboration = useCollaboration(pageId, true, publicLink);
  const [page, setPage] = useState<{
    content: string;
    generation: number;
    permission?: api.PagePermission;
    visitor?: api.User;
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
  const discussionPermission = page && !blocked ? page.permission === 'view' ? 'view' : permission : undefined;
  const linkVisitor = page?.visitor;
  useEffect(() => {
    reportDiscussionAccess({ pageId, permission: discussionPermission, visitor: linkVisitor });
  }, [pageId, discussionPermission, linkVisitor, reportDiscussionAccess]);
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
          visitor?: api.User | null;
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
            ? { content, generation: 0, permission: result.permission, visitor: result.visitor ?? undefined }
            : {
                content: canAdopt ? content : current.content,
                generation:
                  canAdopt && current.content !== content
                    ? current.generation + 1
                    : current.generation,
                permission: result.permission,
                visitor: current.visitor?.id === result.visitor?.id ? current.visitor : result.visitor ?? undefined,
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
    ? 'dbx.row.unavailable'
    : loadError
      ? 'dbx.row.loadFailed'
      : collaboration.state?.error || saveError
        ? 'dbx.row.saveIssue'
        : saving || collaboration.state?.pending
          ? 'dbx.row.saving'
          : connecting
            ? 'dbx.row.connecting'
            : 'dbx.row.saved';
  return (
    <section className="qdb-row-document" aria-label={t('dbx.row.body')}>
      <div className="qdb-row-body-status" data-idle={status === 'dbx.row.saved' || undefined} role="status">
        {t(status)}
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
      {page && !blocked && !publicLink && <RowChildPageLinks pageId={pageId} />}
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
  readOnly: suppliedReadOnly,
  publicLink = false,
  commentUser,
  snapshotRow = false,
  materializeOnOpen = true,
  relatedPreview = false,
  errorMessage,
  published = false,
  publishedBody,
  publicationSlug,
  renderLinkedView,
  theme,
  mode,
  choices = {},
  onChange,
  onRunButton,
  onUpload,
  onCreateOption,
  onEditStatusProperty,
  onChangeOptionColor,
  onDuplicateProperty,
  onVisibilityChange,
  onMoveProperty,
  onPinProperty,
  onPropertySectionChange,
  onPropertyPlacementChange,
  onRowPageOptionsChange,
  onRowPageWidthChange,
  onPropertyModuleChange,
  onResetRowLayout,
  onClose,
  onOpenPage,
  peekNavigation,
  onMove,
  onOpenRelatedRow,
  onOpenRelatedPage,
  onUpdateRelationDisplay,
  onCreateRelationPage,
  onDependencyChange,
  onAddSubItem,
  onSetParent,
  registerNavigationFlush,
}: RowDetailProps) {
  const { t } = useI18n();
  const { user } = useAppContext();
  const readOnly = suppliedReadOnly || published;
  const useStoredRow = snapshotRow || published;
  const centered = mode === 'center';
  const hiddenTransform = centered ? 'translateY(12px)' : 'translateX(100%)';
  const panel = useRef<HTMLElement>(null),
    overlay = useRef<HTMLDivElement>(null),
    animations = useRef<Animation[]>([]);
  const closeButton = useRef<HTMLButtonElement>(null),
    active = useRef(true),
    closingRef = useRef(false);
  const flush = useRef<() => Promise<boolean>>(noopFlush);
  const [showAnalytics, setShowAnalytics] = useState(false);
  const [closing, setClosing] = useState(false),
    [exiting, setExiting] = useState(false),
    [retry, setRetry] = useState(0);
  const [emptySettingsSlot, setEmptySettingsSlot] = useState<HTMLDivElement | null>(null);
  const requestKey = `${databaseId}:${row.id}:${retry}`;
  const [materialized, setMaterialized] = useState<{
    key: string;
    pageId?: string;
    error?: string;
  } | null>(null);
  const current = materialized?.key === requestKey ? materialized : null;
  const bodyPageId = useStoredRow || !materializeOnOpen ? row.pageId : current?.pageId;
  const archive = usePageArchive(!published && !publicLink ? bodyPageId : undefined);
  const changeArchive = async (archived: boolean) => {
    if (await flush.current() && active.current) await archive.change(archived);
  };
  const actions: PageActionMenuItem[] = [];
  if (!readOnly && archive.archive === null) {
    if (onMove && bodyPageId) actions.push({
      id: 'move', label: t('page.actions.move'), icon: <FolderInput size={16} />,
      disabled: closing || archive.pending, run: onMove,
    });
    actions.push({ id: 'archive', label: t('page.archive.action'), icon: <Archive size={16} />,
      disabled: closing || archive.pending, run: () => void changeArchive(true) });
  }
  const [discussionAccess, setDiscussionAccess] = useState<RowDiscussionAccess>();
  const discussion = discussionAccess?.pageId === bodyPageId ? discussionAccess : undefined;
  const discussionPermission = discussion?.permission;
  const analyticsPageId = !publicLink && !published && user && discussionPermission ? bodyPageId : undefined;
  const canReadAnalytics = discussionPermission === 'edit' || discussionPermission === 'full';
  usePageViewRecording(analyticsPageId, user?.id);
  usePageViewRecording(publicLink && discussionPermission ? bodyPageId : undefined, undefined, 'link');
  usePageViewRecording(publicationSlug, undefined, 'publication', row.id);
  if (analyticsPageId) actions.unshift({ id: 'page-analytics',
    label: t(canReadAnalytics ? 'page.analytics.title' : 'page.analytics.myViewHistory'),
    icon: <ChartNoAxesColumn size={16} />, run: () => setShowAnalytics(true) });
  const discussionUser = commentUser ?? discussion?.visitor;
  const discussionPageId = !published && discussionPermission && (!publicLink || discussionUser) ? bodyPageId : undefined;
  const canComment = !!discussionPageId &&
    (discussionPermission === 'comment' || discussionPermission === 'edit' || discussionPermission === 'full');
  const withDiscussions = (content: ReactNode) => (
    <RowCommentScope
      pageId={discussionPageId}
      canComment={canComment}
      publicLink={publicLink}
      currentUser={discussionUser}
      options={data.rowPageOptions}
      theme={theme}
    >
      {content}
    </RowCommentScope>
  );
  const titleProperty = data.schema.properties.find((property) => property.type === 'title');
  const title = titleProperty ? String(row.cells[titleProperty.id] ?? '') : '';
  const registerFlush = useCallback((callback: () => Promise<boolean>) => {
    flush.current = callback;
  }, []);
  useEffect(() => {
    registerNavigationFlush?.(() =>
      closingRef.current ? Promise.resolve(false) : flush.current(),
    );
    return () => registerNavigationFlush?.(null);
  }, [registerNavigationFlush]);
  useLayoutEffect(() => {
    if (
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches &&
      panel.current &&
      overlay.current
    ) {
      animations.current = [
        panel.current.animate(
          [
            { transform: hiddenTransform, opacity: centered ? 0 : 1 },
            { transform: 'none', opacity: 1 },
          ],
          { duration: 240, easing: 'cubic-bezier(.22,1,.36,1)' },
        ),
      ];
      if (centered)
        animations.current.push(
          overlay.current.animate(
            [{ backgroundColor: 'transparent' }, { backgroundColor: 'rgba(0,0,0,.28)' }],
            { duration: 200, easing: 'ease-out' },
          ),
        );
    }
    return () => {
      animations.current.forEach((animation) => animation.cancel());
    };
  }, [centered, hiddenTransform]);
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
        const { transform, opacity } = getComputedStyle(panel.current);
        const { backgroundColor } = getComputedStyle(overlay.current);
        animations.current.forEach((animation) => animation.cancel());
        animations.current = [
          panel.current.animate(
            [
              { transform, opacity },
              { transform: hiddenTransform, opacity: centered ? 0 : 1 },
            ],
            { duration: 180, easing: 'cubic-bezier(.4,0,1,1)', fill: 'forwards' },
          ),
        ];
        if (centered)
          animations.current.push(
            overlay.current.animate([{ backgroundColor }, { backgroundColor: 'transparent' }], {
              duration: 180,
              easing: 'ease-in',
              fill: 'forwards',
            }),
          );
        await Promise.allSettled(animations.current.map((animation) => animation.finished));
      }
      if (active.current) onClose();
    } finally {
      closingRef.current = false;
      if (active.current) setClosing(false);
    }
  }, [centered, hiddenTransform, onClose]);
  useEffect(() => {
    active.current = true;
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (useStoredRow || !materializeOnOpen || !databaseId) return;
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
  }, [databaseId, row.id, requestKey, useStoredRow, materializeOnOpen, t]);
  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        document.querySelector(EDITOR_POPUPS) ||
        (!relatedPreview && document.querySelector('[data-related-row-preview]'))
      )
        return;
      if (event.key === 'Escape') {
        if (panel.current?.querySelector('.qdb-row-properties[data-row-details-open]:not([hidden] *)')) return;
        event.preventDefault();
        void requestClose();
      }
      if (!centered || event.key !== 'Tab' || !panel.current?.contains(event.target as Node)) return;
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
  }, [centered, relatedPreview, requestClose]);
  const navigatePeek = (event: ReactKeyboardEvent<HTMLElement>) => {
    const key = event.key.toLowerCase();
    const target = event.target;
    if (!peekNavigation || (key !== 'j' && key !== 'k') || !event.ctrlKey || event.metaKey || event.altKey ||
        event.shiftKey !== /^Mac/.test(navigator.platform) || event.defaultPrevented || event.repeat ||
        event.nativeEvent.isComposing || event.keyCode === 229 || closingRef.current ||
        !(target instanceof HTMLElement) || !event.currentTarget.contains(target) || target.isContentEditable ||
        target.closest('input,textarea,select,[role="textbox"]') ||
        document.querySelector(EDITOR_POPUPS) ||
        document.querySelector('[aria-modal="true"]:not(.qdb-row-detail),[data-related-row-preview]')) return;

    const order = peekNavigation.order.current;
    const containing = order?.sections.filter(({ rows }) => rows.some(({ id }) => id === row.id));
    const section = containing?.find(({ id }) => id === order?.preferredSection?.current) ?? containing?.[0];
    if (!section) return;
    const index = section.rows.findIndex(({ id }) => id === row.id);
    event.preventDefault();
    const neighbor = section.rows[index + (key === 'j' ? 1 : -1)];
    if (neighbor) peekNavigation.open(neighbor);
  };
  return createPortal(
    <div
      ref={overlay}
      className="qdb-row-overlay"
      data-related-row-preview={relatedPreview || undefined}
      data-mode={mode}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) void requestClose();
      }}
    >
      <aside
        ref={panel}
        className="qdb-row-detail"
        role="dialog"
        aria-label={t('dbx.row.detail')}
        aria-modal={centered}
        aria-busy={closing}
        onKeyDown={navigatePeek}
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
          {!useStoredRow && <button
            type="button"
            disabled={closing || (!bodyPageId && materializeOnOpen)}
            onClick={async () => {
              if (closingRef.current) return;
              closingRef.current = true;
              setClosing(true);
              try {
                if (!await flush.current() || !active.current) return;
                const pageId = bodyPageId ?? (databaseId ? (await api.databaseRowPage(databaseId, row.id)).pageId : undefined);
                if (pageId && active.current) {
                  if (onOpenPage) onOpenPage(pageId);
                  else window.location.href = `${publicLink ? '/l' : ''}/${pageId}`;
                }
              } catch (cause) {
                if (active.current) setMaterialized({
                  key: requestKey,
                  error: cause instanceof Error ? cause.message : t('dbx.row.loadFailed'),
                });
              } finally {
                closingRef.current = false;
                if (active.current) setClosing(false);
              }
            }}
          >
            <ArrowUpRight size={15} />
            {t('dbx.row.openPage')}
          </button>}
          <PageActionMenu label={t('page.actions.label')} groups={[actions]} />
        </header>
        {analyticsPageId && showAnalytics && <PageAnalyticsDialog pageId={analyticsPageId}
          canReadAnalytics={canReadAnalytics} theme={theme} onClose={() => setShowAnalytics(false)} />}
        <div className="qdb-row-scroll">
          {errorMessage && <p className="qdb-row-error" role="alert">{errorMessage}</p>}
          {bodyPageId && <PageArchiveBanner status={archive} pageId={bodyPageId} onUnarchive={() => void changeArchive(false)} />}
          <div className="qdb-row-heading">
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
            <div ref={setEmptySettingsSlot} className="qdb-row-heading-settings" />
          </div>
          {withDiscussions(<RowLayoutTabs
            layout={(publicLink || published) && !renderLinkedView ? undefined : data.rowLayoutTabs}
            theme={theme}
            rowContext={databaseId ? { databaseId, rowId: row.id } : undefined}
            beforeOpenRow={() => flush.current()}
            renderLinkedView={renderLinkedView}
            renderProperties={(pinnedSlot) => (
              <RowProperties
                data={data}
                row={row}
                propertyCommentPageId={discussionPageId}
                pinnedSlot={pinnedSlot}
                emptySettingsSlot={pinnedSlot === undefined ? emptySettingsSlot : undefined}
                readOnly={readOnly}
                choices={choices}
                onOpenRelatedPage={onOpenRelatedPage}
                onUpdateRelationDisplay={onUpdateRelationDisplay}
                onCreateRelationPage={onCreateRelationPage}
                onChange={onChange}
                onRunButton={!readOnly ? onRunButton : undefined}
                onUpload={onUpload}
                onCreateOption={onCreateOption}
                onEditStatusProperty={onEditStatusProperty}
                onChangeOptionColor={onChangeOptionColor}
                onDuplicateProperty={onDuplicateProperty}
                onVisibilityChange={onVisibilityChange}
                onMoveProperty={onMoveProperty}
                onPinProperty={onPinProperty}
                onPropertySectionChange={onPropertySectionChange}
                onPropertyPlacementChange={onPropertyPlacementChange}
                onRowPageOptionsChange={onRowPageOptionsChange}
                onRowPageWidthChange={onRowPageWidthChange}
                onPropertyModuleChange={onPropertyModuleChange}
                onResetRowLayout={onResetRowLayout}
              />
            )}
          >
            {!published && <RowPageDiscussion />}
            {onOpenRelatedRow && (
              <SubItemRowLinks
                data={data}
                row={row}
                onOpen={onOpenRelatedRow}
                onAdd={!readOnly && onAddSubItem ? () => onAddSubItem(row) : undefined}
                onSetParent={!readOnly && onSetParent ? () => onSetParent(row) : undefined}
              />
            )}
            {onOpenRelatedRow && (
              <RowDependencyLinks
                data={data}
                row={row}
                onOpen={onOpenRelatedRow}
                onChange={readOnly ? undefined : onDependencyChange}
              />
            )}
            {published ? publishedBody != null && (
              <section className="qdb-row-document" aria-label={t('dbx.row.body')}>
                <div className="qdb-row-body">{publishedBody}</div>
              </section>
            ) : current?.error && !snapshotRow ? (
              <div className="qdb-row-error" role="alert">
                {current.error}
                {materializeOnOpen && <button type="button" onClick={() => setRetry((value) => value + 1)}>
                  {t('dbx.row.retry')}
                </button>}
              </div>
            ) : bodyPageId ? (
              <RowBody
                key={bodyPageId}
                pageId={bodyPageId}
                publicLink={publicLink}
                readOnly={readOnly}
                theme={theme}
                registerFlush={registerFlush}
                reportDiscussionAccess={setDiscussionAccess}
              />
            ) : !snapshotRow && materializeOnOpen && (
              <p className="qdb-row-loading" role="status">
                {t('common.loading')}
              </p>
            )}
          </RowLayoutTabs>)}
        </div>
      </aside>
    </div>,
    document.body,
  );
}

export function RowDetail(props: RowDetailProps) {
  const { mode, published, publicLink } = props;
  const origin = useRef(document.activeElement);
  useLayoutEffect(() => {
    if (mode !== 'center') return;
    const background = document.querySelector<HTMLElement>(
      published ? '.published-page' : publicLink ? '.link-page' : '.app-layout',
    );
    if (!background || background.inert) return;
    background.inert = true;
    return () => {
      background.inert = false;
    };
  }, [mode, publicLink, published]);
  useEffect(() => {
    const previous = origin.current;
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return <RowPanel key={`${props.databaseId}:${props.row.id}`} {...props} />;
}

export function RelatedRowPeekStatus({ message, unavailable, onClose }: {
  message: string;
  unavailable: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { theme } = useAppContext();
  const closeButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
          document.querySelector(EDITOR_POPUPS)) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);
  return createPortal(
    <div className="qdb-row-overlay" data-related-row-preview="" data-mode="side">
      <aside className="qdb-row-detail" role="dialog" aria-label={t('dbx.row.detail')} data-theme={theme}>
        <header className="qdb-row-header">
          <button ref={closeButton} type="button" aria-label={t('dbx.row.close')} onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <p className={unavailable ? 'qdb-row-error' : 'qdb-row-loading'}
          role={unavailable ? 'alert' : 'status'}>{message}</p>
      </aside>
    </div>,
    document.body,
  );
}
