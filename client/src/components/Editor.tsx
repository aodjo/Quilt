import { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import { useDocument } from '../hooks/useDocument';
import { useAppContext } from '../App';
import { Breadcrumb } from './Breadcrumb';
import { PageHeader } from './PageHeader';
import { EmojiPicker } from './EmojiPicker';
import { CoverPicker } from './CoverPicker';
import { Comments } from './Comments';
import { AiButton } from './AiButton';
import { AiChat } from './AiChat';
import { QuiltEditor, parseContent, serializeBlocks } from '../lib/editor';
import type { Block, CustomBlockRenderer } from '../lib/editor';
import { useNavigate } from 'react-router-dom';
import { DatabaseIcon } from './SidebarItem';

function NotionPageIcon() {
  return (
    <svg viewBox="4.12 2.37 11.75 15.25" style={{ width: 20, height: 20, display: 'block', flexShrink: 0 }} fill="currentColor">
      <path d="M13.3 14.25a.55.55 0 0 1-.55.55h-5.5a.55.55 0 1 1 0-1.1h5.5a.55.55 0 0 1 .55.55m-.55-1.95a.55.55 0 1 0 0-1.1h-5.5a.55.55 0 0 0 0 1.1z" />
      <path d="M6.25 2.375A2.125 2.125 0 0 0 4.125 4.5v11c0 1.174.951 2.125 2.125 2.125h7.5a2.125 2.125 0 0 0 2.125-2.125V8.121c0-.563-.224-1.104-.622-1.502L11.63 2.997a2.13 2.13 0 0 0-1.502-.622zM5.375 4.5c0-.483.392-.875.875-.875h3.7V6.25A2.05 2.05 0 0 0 12 8.3h2.625v7.2a.875.875 0 0 1-.875.875h-7.5a.875.875 0 0 1-.875-.875zm8.691 2.7H12a.95.95 0 0 1-.95-.95V4.184z" />
    </svg>
  );
}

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
  onRefresh: () => void;
}

export function Editor({ pageId, onRefresh }: Props) {
  const { content, loading, saving, save, reload } = useDocument(pageId);
  const { pages, updatePage, favorites, toggleFavorite, theme, refreshPages } = useAppContext();
  const [ready, setReady] = useState(false);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [showCoverPicker, setShowCoverPicker] = useState(false);
  const [showComments, setShowComments] = useState(false);
  const [showAiChat, setShowAiChat] = useState(false);
  const [aiChatMode, setAiChatMode] = useState<'popup' | 'sidebar'>('popup');
  const [isRepositioning, setIsRepositioning] = useState(false);
  const [coverPosition, setCoverPosition] = useState(50);
  const iconPickerRef = useRef<HTMLDivElement>(null);
  const coverPickerRef = useRef<HTMLDivElement>(null);
  const repositionRef = useRef({ startY: 0, startPos: 0, dragging: false });
  const navigate = useNavigate();

  // Sync sidebar open state to .main for layout shift
  useEffect(() => {
    const main = document.querySelector('.main');
    if (main) {
      main.classList.toggle('comments-open', showComments);
      main.classList.toggle('ai-chat-open', showAiChat && aiChatMode === 'sidebar');
    }
    return () => {
      const m = document.querySelector('.main');
      m?.classList.remove('comments-open');
      m?.classList.remove('ai-chat-open');
    };
  }, [showComments, showAiChat, aiChatMode]);

  const page = pages[pageId];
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
    const title = page?.title || '제목 없음';
    document.title = title;

    // Remove existing favicon
    document.querySelectorAll("link[rel='icon'], link[rel='shortcut icon']").forEach(el => el.remove());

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
        ctx.fillText(icon, 32, 36);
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
  }, [page?.title, icon]);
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
    const blocks = parseContent(content, childPageIds)
      .filter(b => b.type !== 'childPage' || pages[b.props.pageId || '']);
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
        if (!childPage) return null;
        return (
          <div
            className="child-page-block"
            contentEditable={false}
            data-page-id={childPage.id}
          >
            <div className="child-page-inner">
              <span className="child-page-icon">
                {childPage.icon
                  ? <span className="child-page-emoji">{childPage.icon}</span>
                  : childPage.type === 'database'
                    ? <DatabaseIcon />
                    : <NotionPageIcon />}
              </span>
              <span className="child-page-title">{childPage.title || '제목 없음'}</span>
            </div>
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

  // Cover reposition: mouse drag
  const handleCoverMouseDown = useCallback((e: React.MouseEvent) => {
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
  }, [isRepositioning, coverPosition]);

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
        <div className="loading">로딩 중...</div>
      </div>
    );
  }

  return (
    <>
    <Breadcrumb pageId={pageId} />
    <div className="page-wrapper">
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
                저장
              </button>
            ) : (
              <>
                <button className="page-cover-btn" onClick={() => setShowCoverPicker(true)}>
                  커버 변경
                </button>
                {isImageCover && (
                  <button className="page-cover-btn" onClick={() => setIsRepositioning(true)}>
                    위치 변경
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

        {/* Cover picker — only here when no cover yet */}
        {showCoverPicker && !cover && (
          <div className="cover-picker-wrapper" ref={coverPickerRef}>
            <CoverPicker
              current={cover}
              onSelect={(c) => updatePage(pageId, { cover: c })}
              onRemove={() => updatePage(pageId, { cover: '' })}
              onClose={() => setShowCoverPicker(false)}
            />
          </div>
        )}

        <div
          style={{ opacity: ready ? 1 : 0.3, transition: 'opacity 0.2s' }}
          onClick={(e) => {
            const target = e.target as HTMLElement;
            // Child page block click → navigate
            const childPageBlock = target.closest('.child-page-block');
            if (childPageBlock) {
              const pid = childPageBlock.getAttribute('data-page-id');
              if (pid) { navigate(`/${pid}`); return; }
            }
            // Page mention click → navigate
            const mention = target.closest('.quilt-mention-page');
            if (mention) {
              const pid = mention.getAttribute('data-mention-id');
              if (pid) { navigate(`/${pid}`); return; }
            }
          }}
        >
          {initialBlocks && (
            <QuiltEditor
              key={pageId}
              initialBlocks={initialBlocks}
              onChange={handleChange}
              theme={theme}
              customBlockRenderers={customBlockRenderers}
              mentionPages={Object.values(pages).map(p => ({ id: p.id, title: p.title, icon: p.icon }))}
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
    </div>
    {!showAiChat && <AiButton open={false} onClick={() => setShowAiChat(true)} />}
    {showAiChat && (
      <AiChat
        mode={aiChatMode}
        onToggleMode={() => setAiChatMode(m => m === 'popup' ? 'sidebar' : 'popup')}
        onClose={() => setShowAiChat(false)}
        pageContext={page ? { id: page.id, title: page.title || '', content: content || '' } : null}
        onPageModified={() => { reload(); refreshPages(); }}
      />
    )}
    </>
  );
}
