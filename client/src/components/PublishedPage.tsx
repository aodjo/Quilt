import { useEffect, useMemo, useState, useSyncExternalStore, type CSSProperties } from 'react';
import type { CollaborationClient } from '../lib/editor/collaboration';
import { useParams } from 'react-router-dom';
import type { Block, InlineContent } from '../lib/editor/types';
import { InlineContentRenderer } from '../lib/editor/InlineContent';
import { useI18n } from '../i18n';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import '../lib/editor/editor.css';
import { COLOR_MAP, BG_COLOR_MAP } from '../lib/editor/colors';
import { DatabaseSnapshot } from './database/DatabaseSurface';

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
function PublishedBlock({ block, ordinal }: { block: Block; ordinal: number }) {
  const content = <InlineContentRenderer content={safeContent(block.content)} />;
  let view;
  switch (block.type) {
    case 'heading':
      view =
        block.props.level === 1 ? (
          <h2>{content}</h2>
        ) : block.props.level === 2 ? (
          <h3>{content}</h3>
        ) : (
          <h4>{content}</h4>
        );
      break;
    case 'bulletListItem':
      view = (
        <div className="published-list-item">
          <span>•</span>
          <div>{content}</div>
        </div>
      );
      break;
    case 'numberedListItem':
      view = (
        <div className="published-list-item">
          <span>{ordinal}.</span>
          <div>{content}</div>
        </div>
      );
      break;
    case 'checkListItem':
      view = (
        <div className="published-list-item">
          <input type="checkbox" checked={!!block.props.checked} disabled aria-label="Checkbox" />
          <div>{content}</div>
        </div>
      );
      break;
    case 'codeBlock':
      view = (
        <pre>
          <code>
            {block.content.map((item) => (item.type === 'text' ? item.text : item.name)).join('')}
          </code>
        </pre>
      );
      break;
    case 'quote':
      view = <blockquote>{content}</blockquote>;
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
      view = <p>{content}</p>;
  }
  const style: CSSProperties = {
    textAlign: block.props.textAlignment,
    color: COLOR_MAP[block.props.textColor ?? 'default'],
    backgroundColor: BG_COLOR_MAP[block.props.backgroundColor ?? 'default'],
  };
  return (
    <section className="published-block" style={style}>
      {view}
      {block.children.length > 0 && (
        <div className="published-children">{renderBlocks(block.children)}</div>
      )}
    </section>
  );
}
function renderBlocks(blocks: Block[]) {
  let ordinal = 0;
  return blocks.map((block) => {
    ordinal = block.type === 'numberedListItem' ? ordinal + 1 : 0;
    return <PublishedBlock key={block.id} block={block} ordinal={ordinal} />;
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
}: {
  blocks: Block[];
  collaboration?: CollaborationClient | null;
}) {
  const store = useMemo(() => readOnlyBlockStore(blocks, collaboration), [blocks, collaboration]);
  const live = useSyncExternalStore(store.subscribe, store.snapshot);
  return <div className="document-readonly">{renderBlocks(live)}</div>;
}
export function PublishedPage() {
  const { slug = '' } = useParams();
  return <PublishedContent key={slug} slug={slug} />;
}
function PublishedContent({ slug }: { slug: string }) {
  const { t } = useI18n();
  const [page, setPage] = useState<{ title: string; blocks?: Block[]; database?: string } | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    fetch(`/api/public/${encodeURIComponent(slug ?? '')}`, { credentials: 'omit' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Missing publication');
        const result = await response.json(),
          blocks = JSON.parse(result.content);
        if (result.type === 'database') {
          if (active) setPage({ title: result.title, database: result.content });
        } else {
          if (!Array.isArray(blocks)) throw new Error('Invalid publication');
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
            <DatabaseSnapshot content={page.database} />
          ) : (
            renderBlocks(page.blocks ?? [])
          )}
        </article>
      )}
    </main>
  );
}
