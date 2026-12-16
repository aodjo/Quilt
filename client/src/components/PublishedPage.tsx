import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import type { CollaborationClient } from '../lib/editor/collaboration';
import { useParams } from 'react-router-dom';
import { usePageViewRecording } from '../hooks/usePageViewRecording';
import { parseDatabaseSnapshot, scopePublishedDatabaseView } from '../lib/databaseSnapshot';
import { rowOpenMode } from '../lib/databaseView';
import type { Block, InlineContent } from '../lib/editor/types';
import type { HistoryBlockChange } from '../lib/editor/documentHistoryDiff';
import { listMarker } from '../lib/editor/blockTree';
import { InlineContentRenderer } from '../lib/editor/InlineContent';
import { ReadOnlyTextCommentSelection } from '../lib/editor/ReadOnlyTextCommentSelection';
import { useI18n } from '../i18n';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import '../lib/editor/editor.css';
import { COLOR_MAP, BG_COLOR_MAP } from '../lib/editor/colors';
import { DatabaseSnapshot, DatabaseSurface } from './database/DatabaseSurface';
import { LinkedDatabaseBlock } from './database/LinkedDatabaseBlock';
import { RowBlockComments } from './database/RowBlockComments';
import { RowTextCommentHighlights } from './database/RowTextCommentHighlights';
import { RowDetail } from './database/RowDetail';

function safeHref(value: string) {
  try {
    const url = new URL(value);
    return ['https:', 'http:', 'mailto:'].includes(url.protocol) ? value : undefined;
  } catch {
    return undefined;
  }
}
function safeContent(content: InlineContent[]): InlineContent[] {
  return content.map((item) =>
    item.type === 'text'
      ? {
          ...item,
          styles: {
            ...item.styles,
            link: item.styles.link ? safeHref(item.styles.link) : undefined,
          },
        }
      : { ...item, id: '' },
  );
}
function readPublishedBlocks(content: string): Block[] | undefined {
  try {
    const blocks: unknown = JSON.parse(content);
    return Array.isArray(blocks) ? blocks : undefined;
  } catch {
    return undefined;
  }
}
type HistoryDisplay = { changes: ReadonlyMap<string, HistoryBlockChange>; activeBlock?: string };

function PublishedBlock({ block, ordinal, liveLinkedViews, history, listDepth }: {
  listDepth: number;
  block: Block;
  ordinal: number;
  liveLinkedViews: boolean;
  history?: HistoryDisplay;
}) {
  const { t } = useI18n();
  const change = history?.changes.get(block.id);
  const inline = change?.kind === 'edited' ? change.inline : undefined;
  const content = inline ? inline.map(({ kind, content: pieces }, index) => {
    const rendered = <InlineContentRenderer content={safeContent(pieces)} />;
    if (kind === 'added') return <ins key={index} data-history-inline="added">{rendered}</ins>;
    if (kind === 'removed') return <del key={index} data-history-inline="removed">{rendered}</del>;
    return <InlineContentRenderer key={index} content={safeContent(pieces)} />;
  }) : <InlineContentRenderer content={safeContent(block.content)} />;
  const children = block.children.length > 0 && (
    <div className="published-children">
      {renderBlocks(block.children, liveLinkedViews, history, listDepth + Number(block.type.endsWith('ListItem')))}
    </div>
  );
  let view;
  switch (block.type) {
    case 'heading':
      view =
        block.props.level === 1 ? (
          <h2 data-row-comment-text-surface="">{content}</h2>
        ) : block.props.level === 2 ? (
          <h3 data-row-comment-text-surface="">{content}</h3>
        ) : block.props.level === 4 ? (
          <h5 data-row-comment-text-surface="">{content}</h5>
        ) : (
          <h4 data-row-comment-text-surface="">{content}</h4>
        );
      break;
    case 'toggle':
      view = <details className="published-toggle" open>
        <summary data-row-comment-text-surface="">{content}</summary>
        {children}
      </details>;
      break;
    case 'bulletListItem':
      view = (
        <div className="published-list-item">
          <span>{listMarker(0, listDepth)}</span>
          <div data-row-comment-text-surface="">{content}</div>
        </div>
      );
      break;
    case 'numberedListItem':
      view = (
        <div className="published-list-item">
          <span>{listMarker(ordinal, listDepth)}</span>
          <div data-row-comment-text-surface="">{content}</div>
        </div>
      );
      break;
    case 'checkListItem':
      view = (
        <div className="published-list-item">
          <input type="checkbox" checked={!!block.props.checked} disabled aria-label="Checkbox" />
          <div data-row-comment-text-surface="">{content}</div>
        </div>
      );
      break;
    case 'codeBlock':
      view = (
        <pre>
          <code>
            {inline ? content : block.content.map((item) => (item.type === 'text' ? item.text : item.name)).join('')}
          </code>
        </pre>
      );
      break;
    case 'quote':
      view = <blockquote data-row-comment-text-surface="">{content}</blockquote>;
      break;
    case 'urlEmbed':
      view = (
        <p>
          <a href={safeHref(block.props.url ?? '')} rel="noopener noreferrer" target="_blank">
            {block.props.url}
          </a>
        </p>
      );
      break;
    case 'linkedDatabase':
      view = liveLinkedViews
        ? <LinkedDatabaseBlock linkId={block.props.linkedViewId} display={block.props.linkedDisplay} readOnly />
        : block.props.linkedSnapshot
          ? <PublishedDatabaseSnapshot content={block.props.linkedSnapshot} />
          : <p className="quilt-linked-database-unavailable">{t('dbx.link.unavailable')}</p>;
      break;
    case 'mathBlock': {
      let html = '';
      try {
        html = katex.renderToString(block.props.latex ?? '', {
          displayMode: true,
          throwOnError: false,
          trust: false,
        });
      } catch {
        /* show raw below */
      }
      view = html ? (
        <div dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre>{block.props.latex}</pre>
      );
      break;
    }
    default:
      view = <p data-row-comment-text-surface="">{content}</p>;
  }
  const style: CSSProperties = {
    textAlign: block.props.textAlignment,
    color: COLOR_MAP[block.props.textColor ?? 'default'],
    backgroundColor: BG_COLOR_MAP[block.props.backgroundColor ?? 'default'],
  };
  return (
    <section
      className="published-block"
      data-block-id={block.id}
      data-history-change={change?.kind}
      aria-current={history?.activeBlock === block.id ? 'true' : undefined}
      style={style}
    >
      {change && (
        <div className="document-history-block-label">
          {t(`history.change.${change.kind === 'edited' && change.moved ? 'editedAndMoved' : change.kind}`)}
        </div>
      )}
      {view}
      <RowBlockComments blockId={block.id} />
      {block.type !== 'toggle' && children}
    </section>
  );
}
function renderBlocks(blocks: Block[], liveLinkedViews = false, history?: HistoryDisplay, listDepth = 0) {
  let ordinal = 0;
  return blocks.map((block) => {
    const change = history?.changes.get(block.id);
    if (change?.kind !== 'removed') ordinal = block.type === 'numberedListItem' ? ordinal + 1 : 0;
    const blockOrdinal = change?.kind === 'removed' ? change.ordinal ?? 1 : ordinal;
    return <PublishedBlock key={block.id} block={block} ordinal={blockOrdinal} listDepth={listDepth} liveLinkedViews={liveLinkedViews} history={history} />;
  });
}
function readOnlyBlockStore(blocks: Block[], collaboration?: CollaborationClient | null) {
  let current = collaboration?.getBlocks() ?? blocks;
  return {
    snapshot: () => current,
    subscribe: (notify: () => void) => {
      if (!collaboration) return () => {};
      const update = () => {
        current = collaboration.getBlocks();
        notify();
      };
      const unsubscribe = collaboration.subscribe(update);
      update();
      return unsubscribe;
    },
  };
}
export function ReadOnlyBlocks({
  blocks,
  collaboration,
  liveLinkedViews = false,
  history,
}: {
  blocks: Block[];
  collaboration?: CollaborationClient | null;
  liveLinkedViews?: boolean;
  history?: HistoryDisplay;
}) {
  const store = useMemo(() => readOnlyBlockStore(blocks, collaboration), [blocks, collaboration]);
  const live = useSyncExternalStore(store.subscribe, store.snapshot);
  const root = useRef<HTMLDivElement>(null);
  return (
    <div ref={root} className="document-readonly">
      {renderBlocks(live, liveLinkedViews, history)}
      <RowTextCommentHighlights rootRef={root} collaboration={collaboration} />
      <ReadOnlyTextCommentSelection rootRef={root} collaboration={collaboration} />
    </div>
  );
}

function PublishedRowBody({ content }: { content: string }) {
  const blocks = useMemo(() => readPublishedBlocks(content), [content]);
  if (!blocks) return null;
  return <div data-published-row-body=""><ReadOnlyBlocks blocks={blocks} /></div>;
}

function PublishedDatabaseSnapshot({ content, shareView = false, publicationSlug }: {
  content: string;
  shareView?: boolean;
  publicationSlug?: string;
}) {
  const { t } = useI18n();
  const data = useMemo(() => parseDatabaseSnapshot(content), [content]);
  if (!data) return <p role="alert">{t('db.loadFailed')}</p>;

  const layout = data.publishedRowLayout;
  const byTab = new Map(Object.entries(layout?.views ?? {}));
  const bodies = new Map(Object.entries(layout?.bodies ?? {}));
  const rowScopes = new Map(Object.entries(layout?.rowScopes ?? {}));
  const rowLayoutTabs = data.rowLayoutTabs && {
    ...data.rowLayoutTabs,
    tabs: data.rowLayoutTabs.tabs.filter((tab) =>
      byTab.get(tab.id)?.views[0]?.id === tab.viewId && (!tab.relationPropertyId || rowScopes.has(tab.id))),
  };
  const theme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  return (
    <DatabaseSnapshot
      snapshot={data}
      shareView={shareView}
      renderRowDetail={shareView || layout ? (snapshot, row, view, close) => {
        const body = bodies.get(row.id);
        return (
          <RowDetail
            key={row.id}
            row={row}
            data={{ ...snapshot, rowLayoutTabs }}
            choices={snapshot.relationOptions}
            readOnly
            published
            publicationSlug={body === undefined ? undefined : publicationSlug}
            theme={theme}
            mode={shareView && rowOpenMode(view) !== 'center' ? 'side' : 'center'}
            publishedBody={body === undefined ? undefined : <PublishedRowBody content={body} />}
            renderLinkedView={(tab) => {
              const linked = byTab.get(tab.id);
              if (!linked || linked.views[0]?.id !== tab.viewId) return null;
              const scope = tab.relationPropertyId ? rowScopes.get(tab.id) : undefined;
              if (tab.relationPropertyId && !scope) return null;
              const scoped = scope ? scopePublishedDatabaseView(linked, Object.hasOwn(scope, row.id) ? scope[row.id] : []) : linked;
              return (
                <section data-published-row-layout-view="">
                  <DatabaseSurface data={scoped} view={scoped.views[0]} readOnly />
                </section>
              );
            }}
            onChange={() => {}}
            onClose={close}
          />
        );
      } : undefined}
    />
  );
}

export function PublishedPage({ sessionReady }: { sessionReady: boolean }) {
  const { slug = '' } = useParams();
  return <PublishedContent key={slug} slug={slug} sessionReady={sessionReady} />;
}
function PublishedContent({ slug, sessionReady }: { slug: string; sessionReady: boolean }) {
  const { t } = useI18n();
  const [page, setPage] = useState<{ title: string; blocks?: Block[]; database?: string } | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  usePageViewRecording(page && sessionReady ? slug : undefined, undefined, 'publication');
  useEffect(() => {
    let active = true;
    fetch(`/api/public/${encodeURIComponent(slug ?? '')}`, { credentials: 'omit' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Missing publication');
        const result = await response.json();
        if (result.type === 'database') {
          if (active) setPage({ title: result.title, database: result.content });
        } else {
          const blocks = readPublishedBlocks(result.content);
          if (!blocks) throw new Error('Invalid publication');
          if (active) setPage({ title: result.title, blocks });
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [slug]);
  useEffect(() => {
    if (page) document.title = page.title || 'Quilt';
  }, [page]);
  return (
    <main className="published-page">
      <header>
        <a href="/">Quilt</a>
        <span>{t('publish.publicPage')}</span>
      </header>
      {failed ? (
        <h1>{t('publish.unavailable')}</h1>
      ) : !page ? (
        <p>{t('common.loading')}</p>
      ) : (
        <article className={page.database ? 'published-database' : undefined}>
          <h1>{page.title || t('common.untitled')}</h1>
          {page.database ? (
            <PublishedDatabaseSnapshot content={page.database} shareView publicationSlug={sessionReady ? slug : undefined} />
          ) : (
            renderBlocks(page.blocks ?? [])
          )}
        </article>
      )}
    </main>
  );
}
