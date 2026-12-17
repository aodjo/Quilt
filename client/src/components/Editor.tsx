import { PageIconMark, readPageGlyph } from './PageIconMark';
import { useEffect, useState, useRef, useMemo, useCallback, type ReactNode } from 'react';
import { useDocument } from '../hooks/useDocument';
import { useCollaboration } from '../hooks/useCollaboration';
import { commentNotificationIds, usePageComments } from '../hooks/usePageComments';
import { useCommentPermalink, usePermalinkCommentLocation } from '../hooks/useCommentPermalink';
import { usePageArchive } from '../hooks/usePageArchive';
import { useAppContext } from '../App';
import { Breadcrumb } from './Breadcrumb';
import { PageHeader } from './PageHeader';
import { EmojiPicker } from './EmojiPicker';
import { CoverPicker } from './CoverPicker';
import { Comments } from './Comments';
import { AiButton } from './AiButton';
import { AiChat } from './AiChat';
import { QuiltEditor, parseContent, serializeBlocks, isParseError } from '../lib/editor';
import type { Block } from '../lib/editor';
import { DASHBOARD_NAME_LIMIT, type DatabaseBlockMode } from '../../../worker/src/lib/database-block';
import { ApiError, createDatabaseBlock, createPage, restoreLibraryTrash, trashLibraryPages, type Page } from '../lib/api';
import { linkedDatabaseViewPath } from '../lib/databaseView';
import { focusBlock } from '../lib/editor/selection';
import { useNavigate } from 'react-router-dom';
import { useI18n } from '../i18n';
import { PublishDialog } from './PublishDialog';
import { DocumentPresence } from './DocumentPresence';
import { DocumentHistory } from './DocumentHistory';
import { DocumentPageMenu } from './DocumentPageMenu';
import { PageArchiveBanner } from './PageArchiveBanner';
import { WorkspaceNavigationButton } from './WorkspaceNavigation';
import { ReadOnlyBlocks } from './PublishedPage';
import './document-chrome.css';
import { DatabaseRowPageProperties } from './database/DatabaseRowPageProperties';
import { usePageViewRecording } from '../hooks/usePageViewRecording';
import { InputModal } from './Modal';
import { InlineDashboardCreationContext } from './database/InlineDashboardCreationContext';

/** Parse cover string into structured data */
function parseCover(cover?: string) {
  if (!cover) return null;
  if (cover.startsWith('image:')) {
    const firstColon = cover.indexOf(':');
    const secondColon = cover.indexOf(':', firstColon + 1);
    const position = parseInt(cover.substring(firstColon + 1, secondColon)) || 50;
    const url = cover.substring(secondColon + 1);
    return { type: 'image' as const, url, position };
  }
  return { type: 'css' as const, value: cover, position: 50 };
}

interface Props {
  pageId: string;
  preview?: {
    page: Page & { content: string };
    navigation: ReactNode;
    registerFlush: (flush: () => Promise<boolean>) => void;
  };
}

export function Editor({ pageId, preview }: Props) {
  const { t } = useI18n();
  const {
    content, loading, pending, saving, save, flush, reload, reloadWhenClean, hasUnsavedChanges, saveError,
  } = useDocument(pageId, preview?.page.content);
  const { pages, user, updatePage, favorites, toggleFavorite, theme, refreshPages } = useAppContext();
  const [ready, setReady] = useState(false);
  const pageRoot = useRef<HTMLDivElement>(null);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [showCoverPicker, setShowCoverPicker] = useState(false);
  const [showAiChat, setShowAiChat] = useState(false);
  const [showPublish, setShowPublish] = useState(false);
  const [databaseBusy, setDatabaseBusy] = useState(false);
  const [databaseError, setDatabaseError] = useState('');
  const [dashboardAnchor, setDashboardAnchor] = useState<{ pageId: string; blockId: string }>();
  const [newDashboard, setNewDashboard] = useState<{ pageId: string; linkId: string }>();
  const databaseInFlight = useRef(false);
  const databaseAttempt = useRef<{ anchorId: string; mode: DatabaseBlockMode; id: string; name?: string } | null>(null);
  const mounted = useRef(false);
  const shareButtonRef = useRef<HTMLButtonElement>(null);
  const currentBlocksRef = useRef<Block[]>([]);
  const rowChangesPending = useRef<() => boolean>(() => false);
  const registerRowPendingChanges = useCallback((check: () => boolean) => { rowChangesPending.current = check; }, []);
  const [aiChatMode, setAiChatMode] = useState<'popup' | 'sidebar'>('popup');
  const [isRepositioning, setIsRepositioning] = useState(false);
  const [coverPosition, setCoverPosition] = useState(50);
  const [editorKey, setEditorKey] = useState(0);
  const iconPickerRef = useRef<HTMLDivElement>(null);
  const coverPickerRef = useRef<HTMLDivElement>(null);
  const repositionRef = useRef({ startY: 0, startPos: 0, dragging: false });
  const navigate = useNavigate();
  const page = preview ? { ...preview.page, ...pages[pageId], permission: preview.page.permission } : pages[pageId];
  const parent = page?.parentId ? pages[page.parentId] : undefined;
  const databaseId = parent?.type === 'database' ? parent.id : null;
  const submissionCandidate = !!page?.parentId && (!parent ||
    (parent.type === 'database' && parent.permission !== 'edit' && parent.permission !== 'full'));
  const collaboration = useCollaboration(
    pageId,
    !!page && page.type === 'doc' && !page.wrappedKey,
  );
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const permission = collaboration.state?.permission ?? page?.permission;
  const plaintextDocumentPageId = page?.type === 'doc' && !page.wrappedKey && permission ? pageId : undefined;
  usePageViewRecording(page && !page.wrappedKey && !loading && permission ? pageId : undefined, user?.id);
  const registerFlush = preview?.registerFlush;
  useEffect(() => {
    registerFlush?.(async () => {
      if (!(await flush())) return false;
      return collaboration.client?.waitForPendingUpdates() ?? true;
    });
    return () => registerFlush?.(() => Promise.resolve(true));
  }, [registerFlush, flush, collaboration.client]);
  const archive = usePageArchive(page?.type === 'doc' ? pageId : undefined, page?.archive);
  const comments = useCommentPermalink(pageId, !!page && !!permission, !preview);
  const locateComment = usePermalinkCommentLocation(pageId, comments.targetCommentId, pageRoot);

  // Sync sidebar open state to .main for layout shift
  const inPreview = !!preview;
  useEffect(() => {
    if (inPreview) return;
    const main = document.querySelector('.main');
    if (main) {
      main.classList.toggle('comments-open', comments.open);
      main.classList.toggle('ai-chat-open', showAiChat && aiChatMode === 'sidebar');
    }
    return () => {
      const m = document.querySelector('.main');
      m?.classList.remove('comments-open');
      m?.classList.remove('ai-chat-open');
    };
  }, [inPreview, comments.open, showAiChat, aiChatMode]);

  const readOnly = permission === 'view' || permission === 'comment';
  const { comments: commentItems } = usePageComments(page && permission ? pageId : undefined);
  const unreadComments = commentNotificationIds(commentItems).size > 0;
  const icon = page?.icon;
  const cover = page?.cover;
  const coverData = parseCover(cover);
  const isImageCover = coverData?.type === 'image';

  // Sync cover position from data
  useEffect(() => {
    if (coverData) {
      setCoverPosition(coverData.position);
    }
  }, [cover]);

  // Update browser tab title and favicon
  useEffect(() => {
    if (inPreview) return;
    const title = page?.title || t('editor.untitled');
    document.title = title;

    // Remove existing favicon
    document
      .querySelectorAll("link[rel='icon'], link[rel='shortcut icon']")
      .forEach((el) => el.remove());

    const link = document.createElement('link');
    link.rel = 'icon';

    if (icon) {
      // Render emoji to canvas → data URL
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.font = '52px serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const glyph = readPageGlyph(icon);
        if (glyph && glyph.color !== 'currentColor') ctx.fillStyle = glyph.color;
        ctx.fillText(glyph?.text ?? icon, 32, 36);
        link.type = 'image/png';
        link.href = canvas.toDataURL('image/png');
      }
    } else {
      link.type = 'image/svg+xml';
      link.href = '/quilt.svg';
    }

    document.head.appendChild(link);

    return () => {
      document.title = 'Quilt';
    };
  }, [inPreview, page?.title, icon, t]);
  const isFavorite = favorites.includes(pageId);

  const initialBlocks = useMemo(() => {
    if (loading || content === null) return null;
    return parseContent(content);
  }, [content, loading, editorKey]);

  // Stored content that could not be parsed is shown read-only. Mounting the
  // editor on the placeholder would let an edit serialize back over the real
  // content, turning a recoverable load failure into permanent data loss.
  const parseFailed = !!initialBlocks && isParseError(initialBlocks);
  const historyRestore = ready && initialBlocks && !parseFailed &&
    page?.type === 'doc' && !page.wrappedKey &&
    (permission === 'full' || permission === 'edit') &&
    collaboration.mode !== 'checking' ? {
      canStart: () => {
        if (hasUnsavedChanges()) return false;
        if (collaboration.mode === 'legacy') return true;
        const live = collaboration.client?.state;
        return !!live?.connected && live.synced && !live.pending &&
          (live.permission === 'full' || live.permission === 'edit');
      },
      onRestored: async () => {
        void refreshPages();
        if (collaboration.mode === 'live') return true;
        if (!await reloadWhenClean()) return false;
        currentBlocksRef.current = [];
        setEditorKey((key) => key + 1);
        return true;
      },
    } : undefined;
  const commentLocationReady = !!initialBlocks &&
    (parseFailed || collaboration.mode === 'legacy' || collaboration.state?.synced);
  useEffect(() => {
    if (!loading && content !== null) {
      setReady(true);
    }
  }, [content, loading]);

  const handleChange = useCallback(
    (blocks: Block[]) => {
      currentBlocksRef.current = blocks;
      if (!ready || parseFailed || readOnly) return;
      if (collaboration.mode !== 'legacy') return;
      save(serializeBlocks(blocks));
    },
    [ready, parseFailed, readOnly, save, collaboration.mode],
  );

  const createDatabase = async (anchorId: string, mode: DatabaseBlockMode, name?: string, waitForSave = false) => {
    if (databaseInFlight.current) return;
    const focusAnchor = () => requestAnimationFrame(() => {
      if (mounted.current) focusBlock(anchorId, 'end');
    });
    const hasPendingChanges = () => {
      const live = collaboration.client?.state;
      return hasUnsavedChanges() || (collaboration.mode === 'live' && (!live?.connected || !live.synced || live.pending));
    };
    if (!waitForSave && hasPendingChanges()) {
      setDatabaseError(t('dbx.create.waitForSave'));
      focusAnchor();
      return;
    }
    if (mode === 'dashboard' && name === undefined) {
      setDashboardAnchor({ pageId, blockId: anchorId });
      return;
    }
    if (databaseAttempt.current?.anchorId !== anchorId || databaseAttempt.current.mode !== mode || databaseAttempt.current.name !== name)
      databaseAttempt.current = { anchorId, mode, id: crypto.randomUUID(), name };
    const { id } = databaseAttempt.current;
    databaseInFlight.current = true;
    setDatabaseBusy(true);
    setDatabaseError('');
    try {
      if (waitForSave) {
        const saved = await flush();
        const synced = saved && (await collaboration.client?.waitForPendingUpdates() ?? true);
        if (!mounted.current) return;
        if (!synced || hasPendingChanges()) {
          setDatabaseError(t('dbx.create.waitForSave'));
          focusAnchor();
          return;
        }
      }
      if (mode === 'dashboard') setNewDashboard({ pageId, linkId: id });
      const result = await createDatabaseBlock(pageId, id, anchorId, mode, name);
      databaseAttempt.current = null;
      void refreshPages().catch(() => {});
      if (!mounted.current) return;
      if (mode === 'page') {
        navigate(linkedDatabaseViewPath(result.sourceId, result.linkId));
      } else if (collaboration.mode === 'legacy') {
        if (await reloadWhenClean()) {
          currentBlocksRef.current = [];
          if (mounted.current) setEditorKey((key) => key + 1);
        } else if (mounted.current) {
          setDatabaseError(t('dbx.create.reload'));
        }
      }
    } catch (error) {
      if (!mounted.current) return;
      setDatabaseError(t(error instanceof ApiError && error.status === 409 ? 'dbx.create.changed' : 'dbx.create.failed'));
      focusAnchor();
    } finally {
      databaseInFlight.current = false;
      if (mounted.current) setDatabaseBusy(false);
    }
  };

  // Close pickers on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (
        showIconPicker &&
        iconPickerRef.current &&
        !iconPickerRef.current.contains(e.target as Node)
      ) {
        setShowIconPicker(false);
      }
      if (
        showCoverPicker &&
        coverPickerRef.current &&
        !coverPickerRef.current.contains(e.target as Node)
      ) {
        setShowCoverPicker(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showIconPicker, showCoverPicker]);

  // Cover reposition: mouse drag
  const handleCoverMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (!isRepositioning) return;
      e.preventDefault();
      repositionRef.current = { startY: e.clientY, startPos: coverPosition, dragging: true };

      const handleMove = (ev: MouseEvent) => {
        if (!repositionRef.current.dragging) return;
        const delta = repositionRef.current.startY - ev.clientY;
        const newPos = Math.max(0, Math.min(100, repositionRef.current.startPos + delta * 0.3));
        setCoverPosition(newPos);
      };

      const handleUp = () => {
        repositionRef.current.dragging = false;
        window.removeEventListener('mousemove', handleMove);
        window.removeEventListener('mouseup', handleUp);
      };

      window.addEventListener('mousemove', handleMove);
      window.addEventListener('mouseup', handleUp);
    },
    [isRepositioning, coverPosition],
  );

  const handleSavePosition = useCallback(() => {
    setIsRepositioning(false);
    if (coverData?.type === 'image') {
      updatePage(pageId, { cover: `image:${Math.round(coverPosition)}:${coverData.url}` });
    }
  }, [coverData, coverPosition, pageId, updatePage]);

  // Build cover inline styles
  const effectivePosition = isRepositioning ? coverPosition : (coverData?.position ?? 50);
  const coverStyle: React.CSSProperties | undefined = coverData
    ? isImageCover
      ? {
          backgroundImage: `url(${coverData.url})`,
          backgroundSize: 'cover',
          backgroundPosition: `center ${effectivePosition}%`,
        }
      : { background: coverData.value }
    : undefined;

  if (loading) {
    return (
      <div className="page">
        <div className="loading">{t('editor.loading')}</div>
      </div>
    );
  }

  return (
    <>
      <header className="document-topbar">
        {preview ? preview.navigation : <WorkspaceNavigationButton />}
        <div className="document-topbar-breadcrumb">
          <Breadcrumb pageId={pageId} inline />
        </div>
        <div className="document-topbar-actions">
          <DocumentHistory
            pageId={pageId}
            updatedAt={Math.max(page?.updatedAt ?? 0, collaboration.state?.updatedAt ?? 0)}
            client={collaboration.client}
            pending={pending || !!collaboration.state?.pending}
            saving={saving}
            readOnly={readOnly}
            restore={historyRestore}
          />
          {collaboration.mode === 'live' && <DocumentPresence state={collaboration.state} />}
          {collaboration.hosting && (
            <button
              ref={shareButtonRef}
              className="document-share-trigger"
              aria-haspopup="dialog"
              aria-expanded={showPublish}
              onClick={() => setShowPublish((value) => !value)}
            >
              {t('publish.share')}
            </button>
          )}
          {page?.type === 'doc' && (
            <DocumentPageMenu page={page} permission={permission} archive={archive}
              hasPendingEdits={() => hasUnsavedChanges() || !!collaboration.client?.state.pending || rowChangesPending.current()} />
          )}
        </div>
      </header>
      <PageArchiveBanner status={archive} pageId={pageId} />
      <div ref={pageRoot} className="page-wrapper document-page" data-readonly={readOnly}>
        {/* Cover — full width */}
        {cover && coverStyle && (
          <div
            className={`page-cover-container${isRepositioning ? ' repositioning' : ''}`}
            style={coverStyle}
            onMouseDown={handleCoverMouseDown}
          >
            <div className="page-cover-overlay">
              {isRepositioning ? (
                <button className="page-cover-btn" onClick={handleSavePosition}>
                  {t('editor.cover.save')}
                </button>
              ) : (
                <>
                  <button className="page-cover-btn" onClick={() => setShowCoverPicker(true)}>
                    {t('editor.cover.change')}
                  </button>
                  {isImageCover && (
                    <button className="page-cover-btn" onClick={() => setIsRepositioning(true)}>
                      {t('editor.cover.reposition')}
                    </button>
                  )}
                </>
              )}
            </div>
            {/* Cover picker near buttons */}
            {showCoverPicker && (
              <div className="cover-picker-wrapper cover-picker-at-cover" ref={coverPickerRef}>
                <CoverPicker
                  current={cover}
                  onSelect={(c) => updatePage(pageId, { cover: c })}
                  onRemove={() => updatePage(pageId, { cover: '' })}
                  onClose={() => setShowCoverPicker(false)}
                />
              </div>
            )}
          </div>
        )}

        <div className={`page${cover ? ' has-cover' : ''}`}>
          {/* Page toolbar: icon/cover/favorite/comment controls */}
          <div className="page-toolbar">
            {!icon && !readOnly && (
              <button className="page-toolbar-btn" onClick={() => setShowIconPicker(true)}>
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.25" />
                  <circle cx="5.5" cy="6.5" r="1" fill="currentColor" />
                  <circle cx="10.5" cy="6.5" r="1" fill="currentColor" />
                  <path
                    d="M5 10c.8 1.2 2 1.8 3 1.8s2.2-.6 3-1.8"
                    stroke="currentColor"
                    strokeWidth="1.25"
                    strokeLinecap="round"
                  />
                </svg>
                {t('editor.icon.add')}
              </button>
            )}
            {!cover && !readOnly && (
              <div className="page-cover-btn-area" ref={coverPickerRef}>
                <button className="page-toolbar-btn" onClick={() => setShowCoverPicker(true)}>
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <rect
                      x="2"
                      y="3"
                      width="12"
                      height="10"
                      rx="1.5"
                      stroke="currentColor"
                      strokeWidth="1.25"
                    />
                    <circle cx="5.5" cy="6.5" r="1.25" stroke="currentColor" strokeWidth="1" />
                    <path
                      d="M2 11l3-3 2 2 3-3 4 4v1.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 12.5V11z"
                      fill="currentColor"
                      opacity="0.15"
                    />
                    <path
                      d="M2 11l3-3 2 2 3-3 4 4"
                      stroke="currentColor"
                      strokeWidth="1.25"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  {t('editor.cover.add')}
                </button>
                {showCoverPicker && (
                  <CoverPicker
                    current={cover}
                    onSelect={(c) => updatePage(pageId, { cover: c })}
                    onRemove={() => updatePage(pageId, { cover: '' })}
                    onClose={() => setShowCoverPicker(false)}
                  />
                )}
              </div>
            )}
            <button
              className={`page-toolbar-btn ${isFavorite ? 'active' : ''}`}
              onClick={() => toggleFavorite(pageId)}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill={isFavorite ? 'currentColor' : 'none'}
              >
                <path
                  d="M8 2l1.8 3.7 4 .6-2.9 2.8.7 4L8 11.3 4.4 13.1l.7-4L2.2 6.3l4-.6L8 2z"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinejoin="round"
                />
              </svg>
              {isFavorite ? t('editor.favorite.remove') : t('editor.favorite.add')}
            </button>
            <button
              className={`page-toolbar-btn ${comments.open ? 'active-comment' : ''}`}
              onClick={comments.toggle}
              aria-description={unreadComments ? t('comments.unreadAvailable') : undefined}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path
                  d="M2.5 3h11A1.5 1.5 0 0115 4.5v6a1.5 1.5 0 01-1.5 1.5H5l-3 2.5V4.5A1.5 1.5 0 013.5 3h-1z"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M5.5 7h5M5.5 9.5h3"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                />
              </svg>
              {t('editor.comments')}
              {unreadComments && <span className="comment-unread-dot" data-comment-unread-indicator="" aria-hidden="true" />}
            </button>
          </div>

          {/* Icon */}
          <div className="page-icon-area" ref={iconPickerRef}>
            {icon && (
              <button
                className="page-icon-lg"
                disabled={readOnly}
                onClick={() => setShowIconPicker(!showIconPicker)}
              >
                <PageIconMark icon={icon} />
              </button>
            )}
            {showIconPicker && (
              <EmojiPicker
                onSelect={(emoji) => updatePage(pageId, { icon: emoji })}
                onRemove={icon ? () => updatePage(pageId, { icon: '' }) : undefined}
                onClose={() => setShowIconPicker(false)}
              />
            )}
          </div>

          <PageHeader pageId={pageId} readOnly={readOnly} />
          <DatabaseRowPageProperties
            databaseId={databaseId}
            submissionCandidate={submissionCandidate}
            pageId={pageId}
            commentPageId={plaintextDocumentPageId}
            commentItems={commentItems}
            showChildPages={!preview && !!plaintextDocumentPageId}
            readOnly={readOnly}
            canComment={permission === 'comment' || permission === 'edit' || permission === 'full'}
            registerPendingChanges={registerRowPendingChanges}
            beforeOpenRelatedPage={async () => await flush() &&
              (await collaboration.client?.waitForPendingUpdates() ?? true)}
            theme={theme}
          >
            <hr className="page-divider" />
            {databaseBusy && <p className="document-database-creation-status" role="status">{t('dbx.create.saving')}</p>}
            {databaseError && <p className="document-database-creation-status" role="alert">{databaseError}</p>}
            <div
              inert={databaseBusy}
              style={{ opacity: ready ? 1 : 0.3, transition: 'opacity 0.2s' }}
              onClick={(e) => {
                const target = e.target as HTMLElement;
                // Page mention click → navigate
                const mention = target.closest('.quilt-mention-page');
                if (mention) {
                  const pid = mention.getAttribute('data-mention-id');
                  if (pid) {
                    navigate(`/${pid}`);
                    return;
                  }
                }
              }}
            >
              {initialBlocks && parseFailed && (
                <>
                  <p className="editor-parse-error-notice">{t('editor.parseErrorNotice')}</p>
                  <pre className="editor-parse-error">{content}</pre>
                </>
              )}
              {initialBlocks &&
                !parseFailed &&
                (collaboration.mode === 'checking' ||
                  (collaboration.mode === 'live' && !collaboration.state?.synced)) && (
                  <p role="status">
                    {collaboration.state?.error
                      ? t('collaboration.error')
                      : t('collaboration.connecting')}
                  </p>
                )}
              {initialBlocks &&
                !parseFailed &&
                (collaboration.mode === 'legacy' || collaboration.state?.synced) &&
                (readOnly ? (
                  <ReadOnlyBlocks blocks={initialBlocks} collaboration={collaboration.client} liveLinkedViews />
                ) : (
                  <InlineDashboardCreationContext.Provider value={newDashboard?.pageId === pageId ? newDashboard.linkId : undefined}>
                    <QuiltEditor
                      key={`${pageId}-${editorKey}-${collaboration.mode}`}
                      initialBlocks={initialBlocks}
                      childPages={page?.type === 'doc' && !page.wrappedKey && user &&
                        (permission === 'edit' || permission === 'full') &&
                        (page.scope === 'team' || page.ownerId === user.id) ? {
                          save: async () => await flush() && (await collaboration.client?.waitForPendingUpdates() ?? true),
                          create: (title, creationId, initialBlocks) => createPage({
                            parentId: pageId, title, creationId, initialBlocks, scope: page.scope,
                            teamId: page.teamId, workspaceId: page.workspaceId,
                          }),
                          trash: pages => trashLibraryPages(page.workspaceId!, pages.map(p => p.id), { parentId: pageId, pages }),
                          restore: ids => restoreLibraryTrash(page.workspaceId!, ids),
                          refresh: () => { void refreshPages().catch(() => {}); },
                          open: id => navigate(`/${id}`),
                        } : undefined}
                      linkedDatabasePageId={page?.type === 'doc' && !page.wrappedKey ? pageId : undefined}
                      onCreateDatabase={page?.type === 'doc' && !page.wrappedKey &&
                        (permission === 'edit' || permission === 'full')
                        ? (anchorId, mode, options) => void createDatabase(anchorId, mode, undefined, options?.waitForSave)
                        : undefined}
                      collaboration={collaboration.client ?? undefined}
                      onChange={handleChange}
                      theme={theme}
                      mentionPages={Object.values(pages).map((p) => ({
                        isChild: p.type === 'doc' && p.parentId === pageId,
                        id: p.id,
                        title: p.title,
                        icon: p.icon,
                      }))}
                    />
                  </InlineDashboardCreationContext.Provider>
                ))}
            </div>
          </DatabaseRowPageProperties>
          <Comments
            pageId={pageId}
            open={comments.open}
            onClose={comments.close}
            targetCommentId={comments.targetCommentId}
            readOnly={permission === 'view'}
            onLocate={page?.type === 'doc' && !page.wrappedKey && commentLocationReady ? (thread, fromPermalink) => {
              if (thread.blockId || thread.propertyId) locateComment(thread, fromPermalink);
              else pageRoot.current?.querySelector('.page-title')?.scrollIntoView({ block: 'center' });
            } : undefined}
          />
          {saveError && (
            <div className="save-indicator save-indicator-error">{t('editor.saveFailed')}</div>
          )}
          {saving && !saveError && <div className="save-indicator">{t('editor.saving')}</div>}
        </div>
      </div>
      {dashboardAnchor?.pageId === pageId && <InputModal open title={t('dbx.create.dashboard')}
        placeholder={t('dbx.viewName')} defaultValue={t('dbx.layout.dashboard')} maxLength={DASHBOARD_NAME_LIMIT}
        onConfirm={(name) => void createDatabase(dashboardAnchor.blockId, 'dashboard', name)}
        onClose={() => setDashboardAnchor(undefined)} />}
      {showPublish && (
        <PublishDialog
          key={pageId}
          anchorRef={shareButtonRef}
          pageId={pageId}
          title={page?.title ?? ''}
          getContent={() =>
            serializeBlocks(
              currentBlocksRef.current.length ? currentBlocksRef.current : (initialBlocks ?? []),
            )
          }
          onClose={() => setShowPublish(false)}
        />
      )}
      {!preview && !readOnly && !showAiChat && <AiButton open={false} onClick={() => setShowAiChat(true)} />}
      {!preview && !readOnly && showAiChat && (
        <AiChat
          mode={aiChatMode}
          onToggleMode={() => setAiChatMode((m) => (m === 'popup' ? 'sidebar' : 'popup'))}
          onClose={() => setShowAiChat(false)}
          pageContext={
            page ? { id: page.id, title: page.title || '', content: content || '' } : null
          }
          onPageModified={async () => {
            await reload();
            refreshPages();
            setEditorKey((k) => k + 1);
          }}
        />
      )}
    </>
  );
}
