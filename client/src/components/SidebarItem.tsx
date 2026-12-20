import { PageIconMark } from './PageIconMark';
import { useState, useId } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { TreeNode } from '../lib/api';
import { databaseRowSidebarDrag, SIDEBAR_DOCUMENT_DRAG, TABLE_ROW_DRAG, type DatabaseRowSidebarTarget } from '../lib/databaseRowSidebarDrag';
import { useI18n } from '../i18n';
import { SidebarDatabaseViews } from './SidebarDatabaseViews';

interface Props {
  item: TreeNode;
  depth: number;
  onContextMenu?: (e: React.MouseEvent, item: TreeNode) => void;
  onDragStart?: (e: React.DragEvent, item: TreeNode) => void;
  onDropItem?: (
    draggedId: string,
    targetId: string,
    position: 'before' | 'after' | 'inside',
  ) => void;
  onNewSubPage?: (parentId: string, anchor?: HTMLElement) => void;
}

const STORAGE_KEY = 'sidebar-open-pages';

function getOpenPages(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function saveOpenPages(ids: string[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // The branch still expands when storage is unavailable.
  }
}

function isDescendantActive(node: TreeNode, activeId: string): boolean {
  if (node.archived) return false;
  if (node.id === activeId) return true;
  return (node.children || []).some((c) => isDescendantActive(c, activeId));
}

export function PageIcon() {
  return (
    <svg width="16" height="16" viewBox="4.12 2.37 11.75 15.25" fill="currentColor">
      <path d="M13.3 14.25a.55.55 0 0 1-.55.55h-5.5a.55.55 0 1 1 0-1.1h5.5a.55.55 0 0 1 .55.55m-.55-1.95a.55.55 0 1 0 0-1.1h-5.5a.55.55 0 0 0 0 1.1z" />
      <path d="M6.25 2.375A2.125 2.125 0 0 0 4.125 4.5v11c0 1.174.951 2.125 2.125 2.125h7.5a2.125 2.125 0 0 0 2.125-2.125V8.121c0-.563-.224-1.104-.622-1.502L11.63 2.997a2.13 2.13 0 0 0-1.502-.622zM5.375 4.5c0-.483.392-.875.875-.875h3.7V6.25A2.05 2.05 0 0 0 12 8.3h2.625v7.2a.875.875 0 0 1-.875.875h-7.5a.875.875 0 0 1-.875-.875zm8.691 2.7H12a.95.95 0 0 1-.95-.95V4.184z" />
    </svg>
  );
}

export function DragHandleIcon({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
      <path d="M11 18c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2zm-2-8c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm6 4c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z" />
    </svg>
  );
}

export function DatabaseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect
        x="2.5"
        y="2.5"
        width="11"
        height="11"
        rx="1"
        stroke="currentColor"
        strokeWidth="1.25"
      />
      <line x1="2.5" y1="6" x2="13.5" y2="6" stroke="currentColor" strokeWidth="1.25" />
      <line x1="6" y1="6" x2="6" y2="13.5" stroke="currentColor" strokeWidth="1.25" />
    </svg>
  );
}

export function SidebarItem({
  item,
  depth,
  onContextMenu,
  onDragStart,
  onDropItem,
  onNewSubPage,
}: Props) {
  const { t } = useI18n();
  const location = useLocation();
  const indent = 12 + depth * 12;
  const currentPageId = location.pathname.slice(1);
  const children = item.children.filter((child) => !child.archived);
  const hasChildren = children.length > 0;
  const isActive = currentPageId === item.id;
  const isDb = item.type === 'database';
  const canEdit = item.permission !== 'view' && item.permission !== 'comment';
  const canExpand = isDb || hasChildren || (canEdit && !!onNewSubPage);
  const activeBranch = !isDb && hasChildren && isDescendantActive(item, currentPageId);
  const title = item.title || t(isDb ? 'sidebar.untitledDatabase' : 'common.untitled');
  const childrenId = useId();

  const [branch, setBranch] = useState(() => ({
    path: location.pathname,
    active: activeBranch,
    explicitlyOpen: getOpenPages().includes(item.id),
    automaticallyOpen: activeBranch,
  }));
  const [dropPosition, setDropPosition] = useState<'before' | 'after' | 'inside' | null>(null);

  const destinationChanged = branch.path !== location.pathname || branch.active !== activeBranch;
  const automaticallyOpen = !isDb && (branch.automaticallyOpen || (destinationChanged && activeBranch));
  if (destinationChanged)
    setBranch({ ...branch, path: location.pathname, active: activeBranch, automaticallyOpen });
  const open = branch.explicitlyOpen || automaticallyOpen;

  const toggle = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const next = !open;
    setBranch({ ...branch, explicitlyOpen: next, automaticallyOpen: false });
    const saved = getOpenPages().filter((id) => id !== item.id);
    if (next) saved.push(item.id);
    saveOpenPages(saved);
  };

  const handleDragStart = (e: React.DragEvent) => {
    e.dataTransfer.setData('text/plain', item.id);
    if (item.type === 'doc' && item.permission === 'full' && !item.archived && !item.wrappedKey)
      e.dataTransfer.setData(SIDEBAR_DOCUMENT_DRAG, item.id);
    e.dataTransfer.effectAllowed = 'move';
    const row = (e.target as HTMLElement).closest('.nav-row') as HTMLElement;
    if (row) {
      const rect = row.getBoundingClientRect();
      e.dataTransfer.setDragImage(row, e.clientX - rect.left, e.clientY - rect.top);
    }
    onDragStart?.(e, item);
  };

  const getDropPosition = (e: React.DragEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const threshold = 6;
    if (y < threshold) return 'before';
    if (y > rect.height - threshold) return 'after';
    return 'inside';
  };
  const getRowDrop = (e: React.DragEvent) => {
    const drag = databaseRowSidebarDrag(e.currentTarget, e.dataTransfer);
    if (!drag || (item.permission !== 'full' && item.permission !== 'edit') || item.archived ||
        item.wrappedKey || drag.pageIds.has(item.id)) return;
    const position = getDropPosition(e);
    let target: DatabaseRowSidebarTarget;
    if (position === 'inside') {
      if (drag.sourceId === item.id) return;
      target = { title, destination: isDb ? { kind: 'database', databaseId: item.id } : { kind: 'page', pageId: item.id } };
    } else {
      let destination: DatabaseRowSidebarTarget['destination'];
      if (item.parentId) destination = { kind: 'page', pageId: item.parentId };
      else if (item.scope === 'team' && item.teamId) destination = { kind: 'teamspace', teamId: item.teamId };
      else if (item.scope === 'personal') destination = { kind: 'private' };
      else return;
      target = { title, destination, sibling: { pageId: item.id, position } };
    }
    return { drag, target };
  };
  const handleDragOver = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes(TABLE_ROW_DRAG) && !getRowDrop(e)) {
      setDropPosition(null);
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDropPosition(getDropPosition(e));
  };

  const handleDragLeave = () => {
    setDropPosition(null);
  };

  const handleDrop = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes(TABLE_ROW_DRAG)) {
      setDropPosition(null);
      const drop = getRowDrop(e);
      if (!drop || e.dataTransfer.getData(TABLE_ROW_DRAG) !== drop.drag.key) return;
      e.preventDefault();
      e.stopPropagation();
      drop.drag.moveTo(drop.target);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const draggedId = e.dataTransfer.getData('text/plain');
    if (draggedId && draggedId !== item.id && dropPosition) {
      onDropItem?.(draggedId, item.id, dropPosition);
    }
    setDropPosition(null);
  };

  const renderIcon = () => {
    if (item.icon) return <span className="nav-emoji-icon"><PageIconMark icon={item.icon} /></span>;
    if (isDb) return <DatabaseIcon />;
    return <PageIcon />;
  };

  const dropClass = dropPosition ? `drop-${dropPosition}` : '';
  const databaseParams = isActive && isDb ? new URLSearchParams(location.search) : null;

  return (
    <li>
      <div
        className={`nav-row ${isActive ? 'active' : ''} ${dropClass}`}
        style={{ paddingLeft: indent }}
        draggable={canEdit && Boolean(onDropItem || onDragStart)}
        onDragStart={handleDragStart}
        onDragOver={onDropItem ? handleDragOver : undefined}
        onDragLeave={onDropItem ? handleDragLeave : undefined}
        onDrop={onDropItem ? handleDrop : undefined}
      >
        {canExpand ? (
          <button
            type="button"
            className="sidebar-toggle nav-icon-area has-toggle"
            aria-label={t(open ? 'sidebar.collapsePage' : 'sidebar.expandPage', { title })}
            aria-expanded={open}
            aria-controls={open ? childrenId : undefined}
            onClick={toggle}
          >
            <span className="nav-chevron-icon" aria-hidden="true">
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                <path
                  d={open ? 'M2 3.5L5 6.5L8 3.5' : 'M3.5 2L6.5 5L3.5 8'}
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <span className="nav-page-icon" aria-hidden="true">
              {renderIcon()}
            </span>
          </button>
        ) : (
          <span className="nav-icon-area" aria-hidden="true">
            {renderIcon()}
          </span>
        )}
        <Link
          to={`/${item.id}`}
          className="nav-row-link"
          draggable={false}
          aria-current={isActive ? 'page' : undefined}
          onContextMenu={
            onContextMenu
              ? (e) => {
                  e.preventDefault();
                  if (canEdit) onContextMenu(e, item);
                }
              : undefined
          }
        >
          <span className={`nav-label ${!item.title ? 'untitled' : ''}`}>{title}</span>
        </Link>
        {onNewSubPage && canEdit && (
          <button
            type="button"
            className="nav-row-add"
            aria-label={t('creation.addTo', { location: title })}
            onClick={(e) => {
              e.stopPropagation();
              onNewSubPage(item.id, e.currentTarget);
            }}
          >
            +
          </button>
        )}
      </div>
      {open && canExpand && (
        <ul id={childrenId}>
          {isDb ? (
            <SidebarDatabaseViews
              id={item.id}
              indent={indent + 12}
              isActive={isActive && !databaseParams?.get('linkedView')}
              activeViewId={databaseParams?.get('view') ?? null}
            />
          ) : (
            <>
              {children.map((child) => (
                <SidebarItem
                  key={child.id}
                  item={child}
                  depth={depth + 1}
                  onContextMenu={onContextMenu}
                  onDragStart={onDragStart}
                  onDropItem={onDropItem}
                  onNewSubPage={onNewSubPage}
                />
              ))}
              {onNewSubPage && canEdit && (
                <li>
                  <button
                    className="sidebar-empty-add"
                    style={{ paddingLeft: 12 + (depth + 1) * 12 }}
                    onClick={(event) => onNewSubPage(item.id, event.currentTarget)}
                  >
                    {t('app.newPage')}
                  </button>
                </li>
              )}
            </>
          )}
        </ul>
      )}
    </li>
  );
}
