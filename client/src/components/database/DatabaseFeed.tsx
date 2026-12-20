import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FileText, Plus } from 'lucide-react';
import type { DatabaseFeedReaction, DbData, DbProperty, DbRow, DbView, User } from '../../lib/api';
import { databaseRowPage, fetchPage, updateDatabaseFeedReaction, type Page } from '../../lib/api';
import { useAppContext } from '../../App';
import { isParseError, parseContent } from '../../lib/editor';
import { useI18n } from '../../i18n';
import { Comments } from '../Comments';
import { PageIconMark } from '../PageIconMark';
import { ReadOnlyBlocks } from '../PublishedPage';
import { DatabaseFeedReactions } from './DatabaseFeedReactions';
import './database-feed.css';

const pageDiscussion = {};
const keepOpen = () => {};

interface FeedCardProps {
  row: DbRow;
  title: string;
  author?: string;
  icon?: string;
  color?: string;
  snapshotBody?: string;
  publicLink: boolean;
  commentUser?: User;
  databaseId?: string;
  openInBackground: boolean;
  allowComments: boolean;
  showIcon: boolean;
  wrapProperties: boolean;
  properties: ReactNode;
  actions: ReactNode;
  onOpen?: () => void;
}

function FeedCard({
  row, title, author, icon, color, snapshotBody, publicLink, commentUser, databaseId,
  openInBackground, allowComments, showIcon, wrapProperties, properties, actions, onOpen,
}: FeedCardProps) {
  const { locale, t } = useI18n();
  const { user } = useAppContext();
  const card = useRef<HTMLElement>(null);
  const pendingPage = useRef<Promise<string> | undefined>(undefined);
  const reactionWrites = useRef(0);
  const [inRange, setInRange] = useState(false);
  const [materialized, setMaterialized] = useState<string>();
  const [focusComment, setFocusComment] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState<(Page & { content: string })>();
  const [reactions, setReactions] = useState<DatabaseFeedReaction[]>([]);
  const pageId = row.pageId ?? materialized;

  useEffect(() => {
    if (!card.current || !databaseId || inRange) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setInRange(true);
    }, { rootMargin: '350px 0px' });
    observer.observe(card.current);
    return () => observer.disconnect();
  }, [databaseId, inRange]);

  useEffect(() => {
    if (!databaseId || !pageId || !inRange || openInBackground) return;
    const request = new AbortController();
    const revision = reactionWrites.current;
    void fetchPage(pageId, undefined, { signal: request.signal, trackRevision: false, feedReactions: true }).then((next) => {
      if (request.signal.aborted) return;
      const authorized = next.type === 'doc' && !next.wrappedKey && next.parentId === databaseId;
      setPage(authorized ? next : undefined);
      if (reactionWrites.current === revision) setReactions(authorized ? next.feedReactions ?? [] : []);
    }).catch(() => {
      if (!request.signal.aborted) setPage(undefined);
    });
    return () => request.abort();
  }, [databaseId, pageId, inRange, openInBackground, row.updatedAt]);

  const loaded = page?.id === pageId ? page : undefined;
  const content = loaded?.content ?? snapshotBody;
  const blocks = useMemo(() => {
    if (!content) return [];
    const result = parseContent(content);
    return isParseError(result) ? [] : result.filter((block) =>
      block.type !== 'paragraph' || block.content.length || block.children?.length);
  }, [content]);
  const date = new Date(row.createdAt);
  const dateLabel = Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date) : '';
  const effectiveIcon = loaded?.icon || icon;
  const canComment = allowComments && !!loaded?.permission && loaded.permission !== 'view' && !loaded.archive;

  function ensurePage() {
    if (pageId) return Promise.resolve(pageId);
    if (!databaseId) return Promise.reject(new Error(t('dbx.row.loadFailed')));
    pendingPage.current ??= databaseRowPage(databaseId, row.id).then(({ pageId }) => {
      setMaterialized(pageId);
      setInRange(true);
      return pageId;
    }).finally(() => { pendingPage.current = undefined; });
    return pendingPage.current;
  }

  async function startComment() {
    setError('');
    try {
      await ensurePage();
      setFocusComment(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('comments.actionFailed'));
    }
  }

  async function changeReaction(emoji: string, active: boolean) {
    const id = await ensurePage();
    const result = await updateDatabaseFeedReaction(id, emoji, active);
    reactionWrites.current++;
    setReactions(result.reactions);
  }

  return (
    <article ref={card} className="qdb-feed-card" data-row-id={row.id} data-conditional-color={color}
      data-wrap-properties={wrapProperties || undefined}>
      <header className="qdb-feed-heading">
        <div>
          {(author || dateLabel) && <div className="qdb-feed-byline">
            {author && <strong>{author}</strong>}
            {dateLabel && <time dateTime={row.createdAt}>{dateLabel}</time>}
          </div>}
          <h3>
            {onOpen ? <button type="button" onClick={onOpen}>
              {showIcon && (effectiveIcon ? <PageIconMark icon={effectiveIcon} /> : <FileText size={18} aria-hidden="true" />)}
              {title}
            </button> : title}
          </h3>
        </div>
        {actions}
      </header>
      {properties}
      {!!blocks.length && <div className="qdb-feed-body"><ReadOnlyBlocks blocks={blocks} /></div>}
      {(loaded || !row.pageId && allowComments) && <DatabaseFeedReactions
        reactions={reactions} canReact={!!user && (loaded ? canComment : allowComments)} onChange={changeReaction} />}
      {loaded && (!publicLink || commentUser) && <Comments key={loaded.id} inline open pageId={loaded.id}
        scope={pageDiscussion} readOnly={!canComment} publicLink={publicLink} currentUser={commentUser}
        autoFocus={focusComment} onClose={keepOpen} />}
      {!pageId && allowComments && <button type="button" className="qdb-feed-start-comment"
        onClick={() => void startComment()}>{t('comments.newCommentPlaceholder')}</button>}
      {error && <p role="alert" className="thread-action-error">{error}</p>}
    </article>
  );
}

export function DatabaseFeed({
  data, view, rows, properties, databaseId, publicLink = false, commentUser, activeRowId,
  allowComments, rowTitle, renderProperty, rowActions, rowColor, onOpenRow, onAdd,
}: {
  data: DbData;
  view: DbView;
  rows: DbRow[];
  properties: DbProperty[];
  databaseId?: string;
  publicLink?: boolean;
  commentUser?: User;
  activeRowId?: string | null;
  allowComments: boolean;
  rowTitle: (row: DbRow) => string;
  renderProperty: (row: DbRow, property: DbProperty) => ReactNode;
  rowActions: (row: DbRow) => ReactNode;
  rowColor: (row: DbRow) => string | undefined;
  onOpenRow?: (row: DbRow) => void;
  onAdd?: () => void;
}) {
  const { t } = useI18n();
  const pageSize = view.feedLoadLimit ?? 10;
  const [pages, setPages] = useState(1);
  const limit = pageSize * pages;
  const visibleProperties = properties.filter(({ type }) => type !== 'title');

  return <section className="qdb-feed" aria-label={t('dbx.layout.feed')}>
    {rows.slice(0, limit).map((row) => (
      <FeedCard key={row.id} row={row} title={rowTitle(row)} color={rowColor(row)}
        author={view.feedShowAuthor !== false && row.createdBy ? data.feedAuthors?.[row.createdBy] : undefined}
        icon={data.rowIcons?.[row.id]} snapshotBody={data.publishedRowLayout?.bodies?.[row.id]}
        publicLink={publicLink} commentUser={commentUser}
        databaseId={databaseId} allowComments={allowComments} openInBackground={activeRowId === row.id}
        showIcon={view.showPageIcons !== false} wrapProperties={!!view.feedWrapProperties}
        actions={rowActions(row)} onOpen={onOpenRow ? () => onOpenRow(row) : undefined}
        properties={visibleProperties.length > 0 && (
          <dl className="qdb-feed-properties">
            {visibleProperties.map((property) => <div key={property.id}>
              <dt>{property.name}</dt><dd>{renderProperty(row, property)}</dd>
            </div>)}
          </dl>
        )}
      />
    ))}
    {!rows.length && <p className="qdb-empty">{t('dbx.noRows')}</p>}
    {rows.length > limit && <button type="button" className="qdb-load-more"
      onClick={() => setPages((current) => current + 1)}>{t('dbx.feed.loadMore')}</button>}
    {onAdd && <button type="button" className="qdb-feed-add" onClick={onAdd}>
      <Plus size={16} aria-hidden="true" />{t('dbx.newRow')}
    </button>}
  </section>;
}
