import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useCollaboration } from '../hooks/useCollaboration';
import { useI18n } from '../i18n';
import { QuiltEditor, isParseError, parseContent, serializeBlocks } from '../lib/editor';
import type { Block } from '../lib/editor';
import type { PagePermission, User } from '../lib/api';
import * as api from '../lib/api';
import { ReadOnlyBlocks } from './PublishedPage';
import { DocumentPresence } from './DocumentPresence';
import { Comments } from './Comments';
import { DatabaseView } from './DatabaseView';
import { DatabaseSnapshot } from './database/DatabaseSurface';
import './document-chrome.css';

interface LinkDocument {
  id: string;
  title: string;
  icon: string;
  type: 'doc' | 'database';
  content: string;
  permission: PagePermission;
  visitor: User | null;
}
function LinkDatabase({ content }: { content: string }) {
  return <DatabaseSnapshot content={content} />;
}
export function LinkPage({ user, theme }: { user: User | null; theme: 'light' | 'dark' }) {
  const { pageId = '' } = useParams(),
    { t } = useI18n();
  const [page, setPage] = useState<LinkDocument | null>(null),
    [missing, setMissing] = useState(false),
    [error, setError] = useState('');
  const [comments, setComments] = useState(false),
    [google, setGoogle] = useState(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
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
          setComments(false);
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
  const actor = user ?? page?.visitor;
  const collaboration = useCollaboration(pageId, !!actor && page?.type === 'doc', true);
  const permission = collaboration.state?.permission ?? page?.permission;
  const canEdit = !!actor && (permission === 'edit' || permission === 'full');
  const blocks = useMemo(
    () => (page?.type === 'doc' ? parseContent(page.content) : null),
    [page?.content, page?.type],
  );
  const parseFailed = !!blocks && isParseError(blocks);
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
    <main className={`link-page${comments ? ' link-page-comments' : ''}`}>
      <header className="link-page-header">
        <a href="/">Quilt</a>
        <span>{page?.title}</span>
        <div>
          {actor && collaboration.mode === 'live' && (
            <DocumentPresence state={collaboration.state} />
          )}
          {actor && page && (
            <button onClick={() => setComments((value) => !value)}>{t('editor.comments')}</button>
          )}
          {!user && (
            <a
              href={
                google
                  ? `${api.GOOGLE_SIGN_IN_URL}?redirect=${encodeURIComponent(`/l/${pageId}`)}`
                  : '/login'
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
          className={`link-page-document${page.type === 'database' ? ' link-page-database' : ''}`}
        >
          <h1>
            {page.icon && <span>{page.icon} </span>}
            {page.title || t('common.untitled')}
          </h1>
          {blocks &&
            (parseFailed ? (
              <pre>{page.content}</pre>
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
                />
              )
            ) : (
              <ReadOnlyBlocks blocks={blocks} collaboration={collaboration.client} />
            ))}
          {page.type === 'database' &&
            (actor ? (
              <DatabaseView pageId={pageId} readOnly={!canEdit} embedded publicLink theme={theme} />
            ) : (
              <LinkDatabase content={page.content} />
            ))}
          {error && <p role="alert">{error}</p>}
          {collaboration.state?.error && <p role="alert">{t('collaboration.error')}</p>}
        </article>
      )}
      {actor && page && (
        <Comments
          pageId={pageId}
          open={comments}
          onClose={() => setComments(false)}
          readOnly={permission === 'view'}
          currentUser={actor}
        />
      )}
    </main>
  );
}
