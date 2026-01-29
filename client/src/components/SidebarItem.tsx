import { useState, useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { TreeNode } from '../lib/api';

interface Props {
  item: TreeNode;
  depth: number;
  onContextMenu: (e: React.MouseEvent, item: TreeNode) => void;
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

export function SidebarItem({ item, depth, onContextMenu }: Props) {
  const location = useLocation();
  const indent = 12 + depth * 20;
  const currentPageId = location.pathname.slice(1);
  const hasChildren = item.children && item.children.length > 0;
  const isActive = currentPageId === item.id;
  const isDb = item.type === 'database';

  const savedOpen = getOpenPages();
  const defaultOpen = hasChildren
    ? (savedOpen.includes(item.id) || isDescendantActive(item, currentPageId))
    : false;
  const [open, setOpen] = useState(defaultOpen);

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

  const iconAreaClasses = [
    'nav-icon-area',
    hasChildren ? 'has-children' : '',
  ].filter(Boolean).join(' ');

  const renderIcon = () => {
    if (item.icon) return <span className="nav-emoji-icon">{item.icon}</span>;
    if (isDb) return <DatabaseIcon />;
    return <PageIcon />;
  };

  return (
    <li>
      <Link
        to={`/${item.id}`}
        className={`nav-row ${isActive ? 'active' : ''}`}
        style={{ paddingLeft: indent, textDecoration: 'none', color: 'inherit' }}
        onContextMenu={(e) => onContextMenu(e, item)}
      >
        <div className={iconAreaClasses} onClick={hasChildren ? toggle : undefined}>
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
      {hasChildren && open && (
        <ul>
          {item.children!.map(child => (
            <SidebarItem key={child.id} item={child} depth={depth + 1} onContextMenu={onContextMenu} />
          ))}
        </ul>
      )}
    </li>
  );
}
