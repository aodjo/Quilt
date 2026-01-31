import { useState, useEffect, useRef, useCallback } from 'react';
import { useEditorContext } from './EditorContext';
import { useAppContext } from '../../App';
import { searchUsers } from '../api';
import { contentToText } from './InlineContent';
import { focusBlock } from './selection';
import type { InlineContent, MentionContent } from './types';

interface MentionItem {
  mentionType: 'user' | 'page';
  id: string;
  name: string;
  icon?: string;
  secondary?: string;
}

export function MentionMenu() {
  const { state, dispatch, mentionMenu, closeMentionMenu } = useEditorContext();
  const { pages } = useAppContext();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [users, setUsers] = useState<MentionItem[]>([]);
  const menuRef = useRef<HTMLDivElement>(null);
  const fetchTimer = useRef<ReturnType<typeof setTimeout>>();

  const filter = mentionMenu?.filter || '';

  // Fetch users with debounce
  useEffect(() => {
    if (!mentionMenu) return;
    clearTimeout(fetchTimer.current);
    fetchTimer.current = setTimeout(async () => {
      try {
        const { users: found } = await searchUsers(filter);
        setUsers(found.map(u => ({
          mentionType: 'user' as const,
          id: u.id,
          name: u.name || u.username,
          secondary: u.username,
          icon: '👤',
        })));
      } catch {
        setUsers([]);
      }
    }, 150);
    return () => clearTimeout(fetchTimer.current);
  }, [mentionMenu, filter]);

  // Filter pages client-side
  const pageItems: MentionItem[] = mentionMenu
    ? Object.values(pages)
        .filter(p => {
          if (!filter) return true;
          return p.title.toLowerCase().includes(filter.toLowerCase());
        })
        .slice(0, 5)
        .map(p => ({
          mentionType: 'page' as const,
          id: p.id,
          name: p.title || '제목 없음',
          icon: p.icon || '📄',
        }))
    : [];

  const allItems: MentionItem[] = [...users, ...pageItems];

  // Reset selection when filter changes
  useEffect(() => {
    setSelectedIndex(0);
  }, [filter]);

  // Close on outside click
  useEffect(() => {
    if (!mentionMenu) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        closeMentionMenu();
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [mentionMenu, closeMentionMenu]);

  // Insert mention
  const selectItem = useCallback((item: MentionItem) => {
    if (!mentionMenu) return;

    const block = state.blocks.find(b => b.id === mentionMenu.blockId);
    if (!block) { closeMentionMenu(); return; }

    const fullText = contentToText(block.content);
    const atOffset = mentionMenu.triggerOffset;
    // The text to replace: from @ to @ + 1 + filter.length
    const replaceEnd = atOffset + 1 + filter.length;

    const mention: MentionContent = {
      type: 'mention',
      mentionType: item.mentionType,
      id: item.id,
      name: item.name,
    };

    // Build new content: text before @, mention, text after query
    const newContent: InlineContent[] = [];
    const before = fullText.slice(0, atOffset);
    const after = fullText.slice(replaceEnd);

    if (before) {
      newContent.push({ type: 'text', text: before, styles: {} });
    }
    newContent.push(mention);
    if (after) {
      newContent.push({ type: 'text', text: after, styles: {} });
    } else {
      // Add a trailing space after mention so user can continue typing
      newContent.push({ type: 'text', text: ' ', styles: {} });
    }

    dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: mentionMenu.blockId, content: newContent });
    closeMentionMenu();

    // Focus block after mention
    const cursorPos = before.length + `@${item.name}`.length + 1;
    focusBlock(mentionMenu.blockId, cursorPos);
  }, [mentionMenu, state.blocks, filter, dispatch, closeMentionMenu]);

  // Keyboard navigation
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (!mentionMenu) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      setSelectedIndex(prev => Math.min(prev + 1, allItems.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      setSelectedIndex(prev => Math.max(prev - 1, 0));
    } else if (e.key === 'Enter' && allItems.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      selectItem(allItems[selectedIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMentionMenu();
    }
  }, [mentionMenu, allItems, selectedIndex, closeMentionMenu, selectItem]);

  useEffect(() => {
    if (!mentionMenu) return;
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [mentionMenu, handleKeyDown]);

  // Scroll selected into view
  useEffect(() => {
    if (!menuRef.current) return;
    const selected = menuRef.current.querySelector('.quilt-mention-item.selected');
    selected?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  if (!mentionMenu || allItems.length === 0) return null;

  const hasUsers = users.length > 0;
  const hasPages = pageItems.length > 0;

  return (
    <div
      ref={menuRef}
      className="quilt-mention-menu"
      style={{ top: mentionMenu.y, left: mentionMenu.x }}
    >
      {hasUsers && (
        <>
          <div className="quilt-mention-section">유저</div>
          {users.map((item, i) => (
            <div
              key={`user-${item.id}`}
              className={`quilt-mention-item ${i === selectedIndex ? 'selected' : ''}`}
              onMouseEnter={() => setSelectedIndex(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                selectItem(item);
              }}
            >
              <span className="quilt-mention-item-icon">{item.icon}</span>
              <span className="quilt-mention-item-name">{item.name}</span>
              {item.secondary && item.secondary !== item.name && (
                <span className="quilt-mention-item-secondary">@{item.secondary}</span>
              )}
            </div>
          ))}
        </>
      )}
      {hasPages && (
        <>
          <div className="quilt-mention-section">페이지</div>
          {pageItems.map((item, j) => {
            const idx = users.length + j;
            return (
              <div
                key={`page-${item.id}`}
                className={`quilt-mention-item ${idx === selectedIndex ? 'selected' : ''}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  selectItem(item);
                }}
              >
                <span className="quilt-mention-item-icon">{item.icon}</span>
                <span className="quilt-mention-item-name">{item.name}</span>
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}
