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

export function SidebarItem({ item, depth, onContextMenu }: Props) {
  const location = useLocation();
  const indent = 14 + depth * 18;
  const currentPageId = location.pathname.slice(1);
  const hasChildren = item.children && item.children.length > 0;

  if (hasChildren) {
    const savedOpen = getOpenPages();
    const defaultOpen = savedOpen.includes(item.id) || isDescendantActive(item, currentPageId);
    const [open, setOpen] = useState(defaultOpen);

    useEffect(() => {
      if (isDescendantActive(item, location.pathname.slice(1)) && !open) setOpen(true);
    }, [location.pathname]);

    const toggle = () => {
      const next = !open;
      setOpen(next);
      const saved = getOpenPages().filter(id => id !== item.id);
      if (next) saved.push(item.id);
      saveOpenPages(saved);
    };

    const isActive = currentPageId === item.id;

    return (
      <li>
        <div
          className={`nav-row ${isActive ? 'active' : ''}`}
          style={{ paddingLeft: indent }}
          onContextMenu={(e) => onContextMenu(e, item)}
        >
          <span className={`chevron ${open ? 'open' : ''}`} onClick={toggle} />
          <Link to={`/${item.id}`} className="nav-label folder-label" style={{ textDecoration: 'none', color: 'inherit', flex: 1 }}>
            {item.icon && <span className="page-icon-sm">{item.icon}</span>}
            {item.title}
          </Link>
        </div>
        {open && (
          <ul>
            {item.children!.map(child => (
              <SidebarItem key={child.id} item={child} depth={depth + 1} onContextMenu={onContextMenu} />
            ))}
          </ul>
        )}
      </li>
    );
  }

  // Leaf node (no children)
  const isDb = item.type === 'database';
  const isActive = currentPageId === item.id;

  return (
    <li>
      <Link
        className={`nav-row file-row ${isActive ? 'active' : ''}`}
        to={`/${item.id}`}
        style={{ paddingLeft: indent + 22 }}
        onContextMenu={(e) => onContextMenu(e, item)}
      >
        {isDb ? (
          <span className="page-icon-sm">{item.icon || '\ud83d\uddc2\ufe0f'}</span>
        ) : item.icon ? (
          <span className="page-icon-sm">{item.icon}</span>
        ) : (
          <span className="dot" />
        )}
        <span className="nav-label">{item.title}</span>
      </Link>
    </li>
  );
}
