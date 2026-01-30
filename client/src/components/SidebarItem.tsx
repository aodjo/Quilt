import { useState, useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { TreeNode } from '../lib/api';

interface Props {
  item: TreeNode;
  depth: number;
  onContextMenu: (e: React.MouseEvent, item: TreeNode) => void;
  onDragStart?: (e: React.DragEvent, item: TreeNode) => void;
  onDropItem?: (draggedId: string, targetId: string, position: 'before' | 'after' | 'inside') => void;
  onNewSubPage?: (parentId: string) => void;
}

const STORAGE_KEY = 'sidebar-open-pages';

function getOpenPages(): string[] {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); }
  catch { return []; }
}

function saveOpenPages(ids: string[]) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
}

function isDescendantActive(node: TreeNode, activeId: string): boolean {
  if (node.id === activeId) return true;
  return (node.children || []).some(c => isDescendantActive(c, activeId));
}


export function PageIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path
        d="M4.5 1.5h5l3 3v8a1.5 1.5 0 01-1.5 1.5h-6A1.5 1.5 0 013.5 12.5v-10A1 1 0 014.5 1.5z"
        stroke="currentColor" strokeWidth="1.25"
      />
      <path d="M9.5 1.5v3h3" stroke="currentColor" strokeWidth="1.25" />
      <line x1="5.5" y1="8" x2="10.5" y2="8" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
      <line x1="5.5" y1="10.5" x2="9" y2="10.5" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
    </svg>
  );
}

export function DragHandleIcon({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
      <path d="M11 18c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2zm-2-8c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm6 4c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"/>
    </svg>
  );
}

export function DatabaseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="2.5" y="2.5" width="11" height="11" rx="1" stroke="currentColor" strokeWidth="1.25" />
      <line x1="2.5" y1="6" x2="13.5" y2="6" stroke="currentColor" strokeWidth="1.25" />
      <line x1="6" y1="6" x2="6" y2="13.5" stroke="currentColor" strokeWidth="1.25" />
    </svg>
  );
}

export function SidebarItem({ item, depth, onContextMenu, onDragStart, onDropItem, onNewSubPage }: Props) {
  const location = useLocation();
  const indent = 12 + depth * 12;
  const currentPageId = location.pathname.slice(1);
  const hasChildren = item.children && item.children.length > 0;
  const isActive = currentPageId === item.id;
  const isDb = item.type === 'database';

  const savedOpen = getOpenPages();
  const defaultOpen = savedOpen.includes(item.id) || (hasChildren && isDescendantActive(item, currentPageId));
  const [open, setOpen] = useState(defaultOpen);
  const [dropPosition, setDropPosition] = useState<'before' | 'after' | 'inside' | null>(null);

  useEffect(() => {
    if (hasChildren && isDescendantActive(item, location.pathname.slice(1)) && !open) setOpen(true);
  }, [location.pathname]);

  const toggle = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const next = !open;
    setOpen(next);
    const saved = getOpenPages().filter(id => id !== item.id);
    if (next) saved.push(item.id);
    saveOpenPages(saved);
  };

  const handleDragStart = (e: React.DragEvent) => {
    e.dataTransfer.setData('text/plain', item.id);
    e.dataTransfer.effectAllowed = 'move';
    const row = (e.target as HTMLElement).closest('.nav-row') as HTMLElement;
    if (row) {
      const rect = row.getBoundingClientRect();
      e.dataTransfer.setDragImage(row, e.clientX - rect.left, e.clientY - rect.top);
    }
    onDragStart?.(e, item);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = e.currentTarget.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const h = rect.height;
    const threshold = 6;
    if (y < threshold) {
      setDropPosition('before');
    } else if (y > h - threshold) {
      setDropPosition('after');
    } else {
      setDropPosition('inside');
    }
  };

  const handleDragLeave = () => {
    setDropPosition(null);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const draggedId = e.dataTransfer.getData('text/plain');
    if (draggedId && draggedId !== item.id && dropPosition) {
      onDropItem?.(draggedId, item.id, dropPosition);
    }
    setDropPosition(null);
  };

  const iconAreaClasses = ['nav-icon-area', 'has-toggle'].filter(Boolean).join(' ');

  const renderIcon = () => {
    if (item.icon) return <span className="nav-emoji-icon">{item.icon}</span>;
    if (isDb) return <DatabaseIcon />;
    return <PageIcon />;
  };

  const dropClass = dropPosition ? `drop-${dropPosition}` : '';

  return (
    <li>
      <div
        className={`nav-row ${isActive ? 'active' : ''} ${dropClass}`}
        style={{ paddingLeft: indent }}
        draggable
        onDragStart={handleDragStart}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <Link
          to={`/${item.id}`}
          className="nav-row-link"
          draggable={false}
          onContextMenu={(e) => onContextMenu(e, item)}
        >
        <div className={iconAreaClasses} onClick={toggle}>
          <span className="nav-chevron-icon">
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <path
                d={open ? 'M2 3.5L5 6.5L8 3.5' : 'M3.5 2L6.5 5L3.5 8'}
                stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"
              />
            </svg>
          </span>
          <span className="nav-page-icon">{renderIcon()}</span>
        </div>
        <span className={`nav-label ${!item.title ? 'untitled' : ''}`}>
          {item.title || '제목 없음'}
        </span>
        </Link>
        {onNewSubPage && (
          <button className="nav-row-add" onClick={(e) => { e.stopPropagation(); onNewSubPage(item.id); }}>+</button>
        )}
      </div>
      {open && (
        <ul>
          {hasChildren && item.children!.map(child => (
            <SidebarItem key={child.id} item={child} depth={depth + 1} onContextMenu={onContextMenu} onDragStart={onDragStart} onDropItem={onDropItem} onNewSubPage={onNewSubPage} />
          ))}
          {onNewSubPage && (
            <li>
              <button
                className="sidebar-empty-add"
                style={{ paddingLeft: 12 + (depth + 1) * 12 }}
                onClick={() => onNewSubPage(item.id)}
              >
                + 새 페이지
              </button>
            </li>
          )}
        </ul>
      )}
    </li>
  );
}
