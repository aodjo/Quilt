/**
 * MentionMenu - Popup menu for @mentions (users and pages).
 *
 * Triggered when user types @ in a block. Searches users via API
 * and filters pages from EditorContext. Supports keyboard navigation.
 */
import { useState, useEffect, useRef, useCallback } from 'react';
import { useEditorContext } from './EditorContext';
import { searchUsers } from '../api';
import { contentToText } from './InlineContent';
import { focusBlock } from './selection';
import type { InlineContent, MentionContent } from './types';
import { useI18n } from '../../i18n';

interface MentionItem {
  mentionType: 'user' | 'page';
  id: string;
  name: string;
  icon?: string;
  secondary?: string;
}

export function MentionMenu() {
  const { t } = useI18n();
  const { state, dispatch, mentionMenu, closeMentionMenu, mentionPages } = useEditorContext();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [users, setUsers] = useState<MentionItem[]>([]);
  const menuRef = useRef<HTMLDivElement>(null);
  const fetchTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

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

  // Filter pages client-side from EditorContext
  const pageItems: MentionItem[] = mentionMenu
    ? mentionPages
        .filter(p => {
          if (!filter) return true;
          return p.title.toLowerCase().includes(filter.toLowerCase());
        })
        .slice(0, 5)
        .map(p => ({
          mentionType: 'page' as const,
          id: p.id,
          name: p.title || t('common.untitled'),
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

    const atOffset = mentionMenu.triggerOffset;
    const replaceEnd = atOffset + 1 + filter.length; // "@" + query

    const mention: MentionContent = {
      type: 'mention',
      mentionType: item.mentionType,
      id: item.id,
      name: item.name,
    };

    // Slice the InlineContent[] array preserving existing mentions/styles
    const beforeContent = sliceContent(block.content, 0, atOffset);
    const afterContent = sliceContent(block.content, replaceEnd);

    const newContent: InlineContent[] = [
      ...beforeContent,
      mention,
      ...(afterContent.length > 0 ? afterContent : [{ type: 'text' as const, text: ' ', styles: {} }]),
    ];

    dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: mentionMenu.blockId, content: newContent });
    closeMentionMenu();

    // Focus block after mention
    const beforeLen = contentToText(beforeContent).length;
    const cursorPos = beforeLen + `@${item.name}`.length + 1;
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
          <div className="quilt-mention-section">{t('mention.users')}</div>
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
          <div className="quilt-mention-section">{t('mention.pages')}</div>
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

/**
 * Slices InlineContent array by character offset range.
 *
 * Preserves mentions and text styles. Text content can be partially
 * sliced, but mentions are either fully included or excluded.
 *
 * @param content - Array of inline content to slice
 * @param start - Start character offset
 * @param end - End character offset (defaults to content end)
 * @returns Sliced portion of the content array
 */
function sliceContent(content: InlineContent[], start: number, end?: number): InlineContent[] {
  const result: InlineContent[] = [];
  let pos = 0;
  const effectiveEnd = end ?? Infinity;

  for (const item of content) {
    const itemLen = item.type === 'mention' ? `@${item.name}`.length : item.text.length;
    const itemStart = pos;
    const itemEnd = pos + itemLen;
    pos = itemEnd;

    // Completely outside range
    if (itemEnd <= start || itemStart >= effectiveEnd) continue;

    // Completely inside range
    if (itemStart >= start && itemEnd <= effectiveEnd) {
      result.push(item);
      continue;
    }

    // Partially overlapping — only text items can be sliced
    if (item.type === 'text') {
      const sliceStart = Math.max(0, start - itemStart);
      const sliceEnd = Math.min(itemLen, effectiveEnd - itemStart);
      const sliced = item.text.slice(sliceStart, sliceEnd);
      if (sliced) {
        result.push({ type: 'text', text: sliced, styles: { ...item.styles } });
      }
    }
    // Mentions that partially overlap are skipped (can't split a mention)
  }

  return result;
}
