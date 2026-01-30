import { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import { useDocument } from '../hooks/useDocument';
import { useAppContext } from '../App';
import { Breadcrumb } from './Breadcrumb';
import { PageHeader } from './PageHeader';
import { EmojiPicker } from './EmojiPicker';
import { CoverPicker } from './CoverPicker';
import { Comments } from './Comments';
import { QuiltEditor, parseContent, serializeBlocks } from '../lib/editor';
import type { Block, CustomBlockRenderer } from '../lib/editor';
import { useNavigate } from 'react-router-dom';
import { PageIcon, DatabaseIcon } from './SidebarItem';

interface Props {
  pageId: string;
  onRefresh: () => void;
}

export function Editor({ pageId, onRefresh }: Props) {
  const { content, loading, saving, save } = useDocument(pageId);
  const { pages, updatePage, favorites, toggleFavorite, theme } = useAppContext();
  const [ready, setReady] = useState(false);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [showCoverPicker, setShowCoverPicker] = useState(false);
  const [showComments, setShowComments] = useState(false);
  const iconPickerRef = useRef<HTMLDivElement>(null);
  const coverPickerRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  // Sync sidebar open state to .main for layout shift
  useEffect(() => {
    const main = document.querySelector('.main');
    if (main) {
      main.classList.toggle('comments-open', showComments);
    }
    return () => {
      document.querySelector('.main')?.classList.remove('comments-open');
    };
  }, [showComments]);

  const page = pages[pageId];
  const icon = page?.icon;
  const cover = page?.cover;
  const isFavorite = favorites.includes(pageId);

  const childPages = useMemo(() =>
    Object.values(pages)
      .filter(p => p.parentId === pageId)
      .sort((a, b) => a.order - b.order),
    [pages, pageId]
  );

  const [initialBlocks, setInitialBlocks] = useState<Block[] | null>(null);

  useEffect(() => {
    if (loading || content === null) return;
    const childPageIds = childPages.map(c => c.id);
    const blocks = parseContent(content, childPageIds);
    setInitialBlocks(blocks);
    setReady(true);
  }, [content, loading, childPages]);

  const handleChange = useCallback((blocks: Block[]) => {
    if (!ready) return;
    save(serializeBlocks(blocks));
  }, [ready, save]);

  // Custom block renderer for child pages
  const customBlockRenderers = useMemo<Record<string, CustomBlockRenderer>>(() => ({
    childPage: {
      render: (block: Block) => {
        const childPage = pages[block.props.pageId || ''];
        if (!childPage) {
          return (
            <div className="child-page-block missing" contentEditable={false}>
              <span className="child-page-icon"><PageIcon /></span>
              <span className="child-page-title">삭제된 페이지</span>
            </div>
          );
        }
        return (
          <div
            className="child-page-block"
            contentEditable={false}
            onClick={() => navigate(`/${childPage.id}`)}
          >
            <span className="child-page-icon">
              {childPage.icon ? childPage.icon : childPage.type === 'database' ? <DatabaseIcon /> : <PageIcon />}
            </span>
            <span className="child-page-title">{childPage.title || '제목 없음'}</span>
          </div>
        );
      },
    },
  }), [pages, navigate]);

  // Close pickers on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (showIconPicker && iconPickerRef.current && !iconPickerRef.current.contains(e.target as Node)) {
        setShowIconPicker(false);
      }
      if (showCoverPicker && coverPickerRef.current && !coverPickerRef.current.contains(e.target as Node)) {
        setShowCoverPicker(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showIconPicker, showCoverPicker]);

  if (loading) {
    return (
      <div className="page">
        <div className="loading">로딩 중...</div>
      </div>
    );
  }

  return (
    <>
    <Breadcrumb pageId={pageId} />
    <div className="page">
        {/* Cover */}
        {cover && (
          <div
            className="page-cover"
            style={{ background: cover }}
            onClick={() => setShowCoverPicker(true)}
          />
        )}

        {/* Page toolbar: icon/cover/favorite/comment controls */}
        <div className="page-toolbar">
          {!icon && (
            <button className="page-toolbar-btn" onClick={() => setShowIconPicker(true)}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.25"/>
                <circle cx="5.5" cy="6.5" r="1" fill="currentColor"/>
                <circle cx="10.5" cy="6.5" r="1" fill="currentColor"/>
                <path d="M5 10c.8 1.2 2 1.8 3 1.8s2.2-.6 3-1.8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/>
              </svg>
              아이콘 추가
            </button>
          )}
          {!cover && (
            <button className="page-toolbar-btn" onClick={() => setShowCoverPicker(true)}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <rect x="2" y="3" width="12" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.25"/>
                <circle cx="5.5" cy="6.5" r="1.25" stroke="currentColor" strokeWidth="1"/>
                <path d="M2 11l3-3 2 2 3-3 4 4v1.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 12.5V11z" fill="currentColor" opacity="0.15"/>
                <path d="M2 11l3-3 2 2 3-3 4 4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
              커버 추가
            </button>
          )}
          <button
            className={`page-toolbar-btn ${isFavorite ? 'active' : ''}`}
            onClick={() => toggleFavorite(pageId)}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill={isFavorite ? 'currentColor' : 'none'}>
              <path d="M8 2l1.8 3.7 4 .6-2.9 2.8.7 4L8 11.3 4.4 13.1l.7-4L2.2 6.3l4-.6L8 2z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round"/>
            </svg>
            {isFavorite ? '즐겨찾기 해제' : '즐겨찾기'}
          </button>
          <button
            className={`page-toolbar-btn ${showComments ? 'active-comment' : ''}`}
            onClick={() => setShowComments(v => !v)}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path d="M2.5 3h11A1.5 1.5 0 0115 4.5v6a1.5 1.5 0 01-1.5 1.5H5l-3 2.5V4.5A1.5 1.5 0 013.5 3h-1z" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
              <path d="M5.5 7h5M5.5 9.5h3" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/>
            </svg>
            댓글
          </button>
        </div>

        {/* Icon */}
        <div className="page-icon-area" ref={iconPickerRef}>
          {icon && (
            <button className="page-icon-lg" onClick={() => setShowIconPicker(!showIconPicker)}>
              {icon}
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

        <PageHeader pageId={pageId} onRefresh={onRefresh} />
        <hr className="page-divider" />

        {/* Cover picker popover */}
        {showCoverPicker && (
          <div className="cover-picker-wrapper" ref={coverPickerRef}>
            <CoverPicker
              current={cover}
              onSelect={(c) => updatePage(pageId, { cover: c })}
              onRemove={() => updatePage(pageId, { cover: '' })}
              onClose={() => setShowCoverPicker(false)}
            />
          </div>
        )}

        <div style={{ opacity: ready ? 1 : 0.3, transition: 'opacity 0.2s' }}>
          {initialBlocks && (
            <QuiltEditor
              key={pageId}
              initialBlocks={initialBlocks}
              onChange={handleChange}
              theme={theme}
              customBlockRenderers={customBlockRenderers}
            />
          )}
        </div>
        <Comments
          pageId={pageId}
          open={showComments}
          onClose={() => setShowComments(false)}
        />
        {saving && <div className="save-indicator">저장 중...</div>}
      </div>
    </>
  );
}
