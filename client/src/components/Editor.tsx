import React, { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import { useCreateBlockNote } from '@blocknote/react';
import { BlockNoteView } from '@blocknote/mantine';
import { ko } from '@blocknote/core/locales';
import '@blocknote/mantine/style.css';
import { useNavigate } from 'react-router-dom';
import { useDocument } from '../hooks/useDocument';
import { useAppContext } from '../App';
import { Breadcrumb } from './Breadcrumb';
import { PageHeader } from './PageHeader';
import { EmojiPicker } from './EmojiPicker';
import { CoverPicker } from './CoverPicker';
import { Comments } from './Comments';
import { CustomSideMenuController } from './CustomDragHandleMenu';
import { PageIcon, DatabaseIcon, DragHandleIcon } from './SidebarItem';

interface Props {
  pageId: string;
  onRefresh: () => void;
}

export function Editor({ pageId, onRefresh }: Props) {
  const { content, loading, saving, save } = useDocument(pageId);
  const { pages, updatePage, favorites, toggleFavorite, theme } = useAppContext();
  const navigate = useNavigate();
  const [ready, setReady] = useState(false);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [showCoverPicker, setShowCoverPicker] = useState(false);
  const [showComments, setShowComments] = useState(false);
  const iconPickerRef = useRef<HTMLDivElement>(null);
  const coverPickerRef = useRef<HTMLDivElement>(null);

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

  // Child page drag-and-drop reordering
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<number | null>(null); // insert BEFORE this index; childPages.length = after last

  const handleChildDragStart = useCallback((e: React.DragEvent, idx: number) => {
    setDragIdx(idx);
    e.dataTransfer.effectAllowed = 'move';
  }, []);

  const handleChildDragOver = useCallback((e: React.DragEvent, idx: number) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = e.currentTarget.getBoundingClientRect();
    const mid = rect.top + rect.height / 2;
    setDropTarget(e.clientY < mid ? idx : idx + 1);
  }, []);

  const handleChildDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    if (dragIdx === null || dropTarget === null) { setDragIdx(null); setDropTarget(null); return; }
    let to = dropTarget > dragIdx ? dropTarget - 1 : dropTarget;
    if (to === dragIdx) { setDragIdx(null); setDropTarget(null); return; }
    const reordered = [...childPages];
    const [moved] = reordered.splice(dragIdx, 1);
    reordered.splice(to, 0, moved);
    for (let i = 0; i < reordered.length; i++) {
      if (reordered[i].order !== i) {
        await updatePage(reordered[i].id, { order: i });
      }
    }
    setDragIdx(null);
    setDropTarget(null);
  }, [dragIdx, dropTarget, childPages, updatePage]);

  const handleChildDragEnd = useCallback(() => {
    setDragIdx(null);
    setDropTarget(null);
  }, []);

  const editor = useCreateBlockNote({
    dictionary: ko,
    domAttributes: {
      editor: { class: 'notion-editor' },
    },
  });

  useEffect(() => {
    if (loading || content === null || !editor) return;
    setReady(false);

    async function load() {
      let blocks;
      if (content) {
        try {
          const parsed = JSON.parse(content);
          if (parsed.format === 'markdown') {
            // Legacy markdown content - convert to blocks
            const processed = (parsed.content || '').replace(/^(-{3,}|_{3,}|\*{3,})$/gm, '');
            blocks = await editor.tryParseMarkdownToBlocks(processed);
          } else if (Array.isArray(parsed)) {
            // JSON block format
            blocks = parsed;
          } else {
            blocks = await editor.tryParseMarkdownToBlocks('');
          }
        } catch {
          // Plain text fallback (shouldn't happen)
          blocks = await editor.tryParseMarkdownToBlocks(content);
        }
      } else {
        blocks = await editor.tryParseMarkdownToBlocks('');
      }
      editor.replaceBlocks(editor.document, blocks);
      setReady(true);
    }
    load();
  }, [content, loading, editor]);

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
          <BlockNoteView
            editor={editor}
            onChange={() => {
              if (!ready) return;
              const json = JSON.stringify(editor.document);
              save(json);
            }}
            theme={theme}
            sideMenu={false}
          >
            <CustomSideMenuController />
          </BlockNoteView>
        </div>
        {childPages.length > 0 && (
          <div className="child-pages" onDragOver={(e) => e.preventDefault()} onDrop={handleChildDrop}>
            {childPages.map((child, idx) => (
              <React.Fragment key={child.id}>
                {dropTarget === idx && dragIdx !== null && dragIdx !== idx && dragIdx !== idx - 1 && (
                  <div className="child-page-drop-line" />
                )}
                <div
                  className={`child-page-link${dragIdx === idx ? ' dragging' : ''}`}
                  onDragOver={(e) => handleChildDragOver(e, idx)}
                  onDragEnd={handleChildDragEnd}
                >
                  <span
                    className="child-page-drag-handle"
                    draggable
                    onDragStart={(e) => handleChildDragStart(e, idx)}
                  >
                    <DragHandleIcon />
                  </span>
                  <button className="child-page-btn" onClick={() => navigate(`/${child.id}`)}>
                    <span className="child-page-icon">
                      {child.icon ? child.icon : child.type === 'database' ? <DatabaseIcon /> : <PageIcon />}
                    </span>
                    <span className="child-page-title">{child.title || '제목 없음'}</span>
                  </button>
                </div>
              </React.Fragment>
            ))}
            {dropTarget === childPages.length && dragIdx !== null && dragIdx !== childPages.length - 1 && (
              <div className="child-page-drop-line" />
            )}
          </div>
        )}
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
