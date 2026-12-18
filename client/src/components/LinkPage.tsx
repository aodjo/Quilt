import { PageIconMark } from './PageIconMark';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useCollaboration } from '../hooks/useCollaboration';
import { commentNotificationIds, usePageComments } from '../hooks/usePageComments';
import { useCommentPermalink, usePermalinkCommentLocation } from '../hooks/useCommentPermalink';
import { usePublicRowLayoutHost, usePublicRowLayoutTabs } from '../hooks/usePublicRowLayoutTabs';
import { usePageViewRecording } from '../hooks/usePageViewRecording';
import { useI18n } from '../i18n';
import { QuiltEditor, isParseError, parseContent, serializeBlocks } from '../lib/editor';
import type { Block } from '../lib/editor';
import type { PagePermission, User } from '../lib/api';
import * as api from '../lib/api';
import { ReadOnlyBlocks } from './PublishedPage';
import { DocumentPresence } from './DocumentPresence';
import { Comments } from './Comments';
import { DatabaseView } from './DatabaseView';
import { rowOpenMode } from '../lib/databaseView';
import { DatabaseSnapshot } from './database/DatabaseSurface';
import { LinkedDatabaseBlock } from './database/LinkedDatabaseBlock';
import { PublicRowLayoutView } from './database/PublicRowLayoutView';
import { RowDetail } from './database/RowDetail';
import { RowCommentScope, RowPageDiscussion } from './database/RowComments';
import { RowLayoutTabs } from './database/RowLayoutTabs';
import { RowProperties } from './database/RowProperties';
import './document-chrome.css';

interface LinkDocument {
  id: string;
  title: string;
  icon: string;
  type: 'doc' | 'database';
  databaseId?: string;
  content: string;
  permission: PagePermission;
  visitor: User | null;
}
function LinkDatabase({ page, actor, canEdit, theme }: {
  page: LinkDocument;
  actor?: User | null;
  canEdit: boolean;
  theme: 'light' | 'dark';
}) {
  const rowLayoutTabs = usePublicRowLayoutTabs(page.id);
  if (actor) {
    return (
      <DatabaseView
        pageId={page.id}
        readOnly={!canEdit}
        embedded
        publicLink
        publicRowLayout={rowLayoutTabs}
        publicCommentUser={actor}
        theme={theme}
      />
    );
  }
  return (
    <DatabaseSnapshot
      content={page.content}
      shareView
      renderRowDetail={(data, row, view, close) => (
        <RowDetail
          key={row.id}
          databaseId={page.id}
          row={row}
          data={{ ...data, rowLayoutTabs }}
          choices={data.relationOptions}
          readOnly
          publicLink
          snapshotRow
          theme={theme}
          mode={rowOpenMode(view) === 'center' ? 'center' : 'side'}
          renderLinkedView={(tab) => (
            <PublicRowLayoutView hostId={page.id} tabId={tab.id} rowId={tab.relationPropertyId ? row.id : undefined} />
          )}
          onChange={() => {}}
          onClose={close}
        />
      )}
    />
  );
}
export function LinkPage({ user, theme, sessionReady }: { user: User | null; theme: 'light' | 'dark'; sessionReady: boolean }) {
  const { pageId = '' } = useParams(),
    { t } = useI18n();
  const [loadedPage, setPage] = useState<LinkDocument | null>(null),
    [missing, setMissing] = useState(false),
    [error, setError] = useState('');
  const [google, setGoogle] = useState(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const pageRoot = useRef<HTMLElement>(null);
  useEffect(() => {
    void api
      .fetchSsoStatus()
      .then((value) => setGoogle(value.google))
      .catch(() => {});
  }, []);
  useEffect(() => {
    let active = true,
      inFlight = false;
    const controller = new AbortController();
    api.setWorkspaceId(null);
    api.setLinkPageId(pageId);
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const response = await fetch(`/api/link-pages/${encodeURIComponent(pageId)}`, {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (!active) return;
        if (response.status === 404) {
          setMissing(true);
          setPage(null);
          return;
        }
        if (!response.ok) throw new Error('Link unavailable');
        const value = (await response.json()) as LinkDocument;
        if (active) {
          setPage(value);
          setMissing(false);
          setError('');
        }
      } catch {
        if (active) setError(t('sharing.linkFailed'));
      } finally {
        inFlight = false;
      }
    };
    void refresh();
    const interval = setInterval(() => void refresh(), 2000);
    window.addEventListener('quilt:page-permissions', refresh);
    return () => {
      active = false;
      controller.abort();
      clearInterval(interval);
      clearTimeout(saveTimer.current);
      api.setLinkPageId(null);
      window.removeEventListener('quilt:page-permissions', refresh);
    };
  }, [pageId, user?.id, t]);
  const page = loadedPage?.id === pageId ? loadedPage : null;
  const rowHostId = page?.type === 'doc' ? page.databaseId : undefined;
  const rowLayoutTabs = usePublicRowLayoutTabs(rowHostId);
  const rowHost = usePublicRowLayoutHost(rowHostId);
  const linkedRow = rowHost?.rows.find((row) => row.pageId === pageId);
  const actor = user ?? page?.visitor;
  const collaboration = useCollaboration(pageId, !!actor && page?.type === 'doc', true);
  const permission = collaboration.state?.permission ?? page?.permission;
  const comments = useCommentPermalink(pageId, !!actor && !!page?.permission);
  const locateComment = usePermalinkCommentLocation(pageId, comments.targetCommentId, pageRoot);
  const canEdit = !!actor && (permission === 'edit' || permission === 'full');
  const discussionPageId = actor && page?.type === 'doc' && page.permission ? pageId : undefined;
  const { comments: commentItems } = usePageComments(actor && page?.permission ? pageId : undefined, true);
  const unreadComments = commentNotificationIds(commentItems).size > 0;
  const canComment = !!actor && page?.permission !== 'view' &&
    (permission === 'comment' || permission === 'edit' || permission === 'full');
  const blocks = useMemo(
    () => (page?.type === 'doc' ? parseContent(page.content) : null),
    [page?.content, page?.type],
  );
  const parseFailed = !!blocks && isParseError(blocks);
  usePageViewRecording(page && !parseFailed && sessionReady ? page.id : undefined, undefined, 'link');
  const commentLocationReady = !!blocks &&
    (parseFailed || !canEdit || collaboration.mode === 'legacy' || collaboration.state?.synced);
  const title = page?.title;
  useEffect(() => {
    if (title !== undefined) document.title = title || 'Quilt';
  }, [title]);
  const changed = (value: Block[]) => {
    if (!canEdit || parseFailed || collaboration.mode !== 'legacy') return;
    const content = serializeBlocks(value);
    if (content === page?.content) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      void api.saveContent(pageId, content).catch(() => setError(t('editor.saveFailed')));
    }, 500);
  };
  return (
    <main className={`link-page${comments.open ? ' link-page-comments' : ''}`}>
      <header className="link-page-header">
        <a href="/">Quilt</a>
        <span>{page?.title}</span>
        <div>
          {actor && collaboration.mode === 'live' && (
            <DocumentPresence state={collaboration.state} />
          )}
          {actor && page && (
            <button
              onClick={comments.toggle}
              aria-description={unreadComments ? t('comments.unreadAvailable') : undefined}
            >
              {t('editor.comments')}
              {unreadComments && <span className="comment-unread-dot" data-comment-unread-indicator="" aria-hidden="true" />}
            </button>
          )}
          {!user && (
            <a
              href={
                google
                  ? `${api.GOOGLE_SIGN_IN_URL}?redirect=${encodeURIComponent(`/l/${pageId}`)}`
                  : `/login?redirect=${encodeURIComponent(`/l/${pageId}`)}`
              }
            >
              {t('sharing.signIn')}
            </a>
          )}
        </div>
      </header>
      {missing ? (
        <h1 className="link-page-message">{t('sharing.linkUnavailable')}</h1>
      ) : !page ? (
        <p className="link-page-message">{error || t('common.loading')}</p>
      ) : (
        <article
          ref={pageRoot}
          className={`link-page-document${page.type === 'database' ? ' link-page-database' : ''}`}
        >
          <h1 ref={titleRef}>
            {page.icon && <span><PageIconMark icon={page.icon} /> </span>}
            {page.title || t('common.untitled')}
          </h1>
          {blocks && (
            <RowCommentScope
              pageId={discussionPageId}
              canComment={canComment}
              publicLink
              items={commentItems}
              currentUser={actor ?? undefined}
              options={linkedRow ? rowHost?.rowPageOptions : undefined}
              theme={theme}
            >
              <RowLayoutTabs
                layout={rowLayoutTabs}
                theme={theme}
                renderLinkedView={rowHostId ? (tab) => tab.relationPropertyId && !linkedRow ? (
                  <p role="status">{t('common.loading')}</p>
                ) : (
                  <PublicRowLayoutView hostId={rowHostId} tabId={tab.id} rowId={tab.relationPropertyId ? linkedRow?.id : undefined} />
                ) : undefined}
                renderProperties={rowHost && linkedRow ? (pinnedSlot) => (
                  <RowProperties
                    data={rowHost}
                    row={linkedRow}
                    propertyCommentPageId={discussionPageId}
                    choices={rowHost.relationOptions}
                    readOnly
                    pinnedSlot={pinnedSlot}
                    onChange={() => {}}
                  />
                ) : undefined}
              >
                {linkedRow && <RowPageDiscussion />}
                {parseFailed ? (
                  <pre className="link-page-unparsed">{page.content}</pre>
                ) : canEdit ? (
                  collaboration.mode === 'checking' ||
                  (collaboration.mode === 'live' && !collaboration.state?.synced) ? (
                    <p>{t('collaboration.connecting')}</p>
                  ) : (
                    <QuiltEditor
                      key={`${pageId}-${collaboration.mode}`}
                      initialBlocks={blocks}
                      collaboration={collaboration.client ?? undefined}
                      onChange={changed}
                      theme={theme}
                      customBlockRenderers={!user ? {
                        linkedDatabase: { render: (block) => <LinkedDatabaseBlock linkId={block.props.linkedViewId} readOnly live={false} /> },
                      } : undefined}
                    />
                  )
                ) : (
                  <ReadOnlyBlocks blocks={blocks} collaboration={collaboration.client} liveLinkedViews={!!user} />
                )}
              </RowLayoutTabs>
            </RowCommentScope>
          )}
          {page.type === 'database' && (
            <LinkDatabase key={page.id} page={page} theme={theme} actor={actor} canEdit={canEdit} />
          )}
          {error && <p role="alert">{error}</p>}
          {collaboration.state?.error && <p role="alert">{t('collaboration.error')}</p>}
        </article>
      )}
      {actor && page && (
        <Comments
          key={pageId}
          pageId={pageId}
          open={comments.open}
          onClose={comments.close}
          targetCommentId={comments.targetCommentId}
          readOnly={!canComment}
          currentUser={actor}
          publicLink
          onLocate={page.type === 'doc' && commentLocationReady ? (thread, fromPermalink) => {
            if (thread.blockId || thread.propertyId) locateComment(thread, fromPermalink);
            else titleRef.current?.scrollIntoView({ block: 'center' });
          } : undefined}
        />
      )}
    </main>
  );
}
