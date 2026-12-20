import { PageIconMark } from './PageIconMark';
import { SidebarItem, PageIcon } from './SidebarItem';
import { ContextMenu } from './ContextMenu';
import { InputModal, ConfirmModal } from './Modal';
import { SettingsModal } from './SettingsModal';
import type { TreeNode, User } from '../lib/api';
import type { LibraryPreferences } from '../../../worker/src/lib/library-types';

import { useState, useCallback, useRef, useEffect, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, House, LibraryBig, ShieldCheck, SquarePen, X } from 'lucide-react';
import { useNavigate, Link, NavLink } from 'react-router-dom';
import { useAppContext } from '../App';
import * as api from '../lib/api';
import { useI18n } from '../i18n';
import { useWorkspaces } from '../workspaces';
import { WorkspaceMenu } from './WorkspaceMenu';
import { InboxNav } from './Inbox';
import { SidebarTabsBar } from './SidebarTabsBar';
import { SidebarPinnedViews } from './SidebarPinnedViews';
import { useSidebarLayout } from '../hooks/useSidebarLayout';
import { usePageCreation, type PageDestination } from '../hooks/usePageCreation';
import { workspaceNavigationId } from '../hooks/useWorkspaceNavigation';
import './page-creation.css';

interface Props {
  sharedTree: TreeNode[];
  personalTree: TreeNode[];
  teamTrees: Record<string, TreeNode[]>;
  libraryPreferences?: LibraryPreferences;
  onRefresh: () => void;
  user?: User | null;
  isAdmin: boolean;
  onSearchOpen?: () => void;
  onTrashOpen?: (button: HTMLAnchorElement) => void;
  theme?: 'light' | 'dark';
  onToggleTheme?: () => void;
  navigationRef?: Ref<HTMLElement>;
  inert?: boolean;
  onCloseNavigation?: () => void;
}

interface MenuState {
  x: number;
  y: number;
  item: TreeNode;
}

type ModalState =
  | { type: 'rename'; item: TreeNode }
  | { type: 'delete'; item: TreeNode }
  | { type: 'inviteTeam'; teamId: string }
  | null;

export function Sidebar({
  sharedTree,
  personalTree,
  teamTrees,
  libraryPreferences,
  onRefresh,
  user,
  isAdmin,
  onSearchOpen,
  onTrashOpen,
  theme,
  onToggleTheme,
  navigationRef,
  inert = false,
  onCloseNavigation,
}: Props) {
  const { t } = useI18n();
  const activeTab = useSidebarLayout()?.active.id ?? 'home';
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const [userMenu, setUserMenu] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  if (inert && (menu || modal || userMenu || showSettings)) {
    setMenu(null);
    setModal(null);
    setUserMenu(false);
    setShowSettings(false);
  }
  const [sectionOpen, setSectionOpen] = useState<Record<string, boolean>>({ personal: true });
  const userMenuRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuAnchor, setMenuAnchor] = useState({ top: 52, left: 10 });
  const navigate = useNavigate();
  const { pages, favorites, teams } = useAppContext();
  const workspace = useWorkspaces();
  const creation = usePageCreation();
  const createDocument = (destination: PageDestination = {}) => {
    if (creation.creating) return;
    void creation.create('doc', { ...destination, workspaceId: workspace.active.id }).catch(() => {});
  };
  const createChildDocument = (parentId: string) => {
    const parent = pages[parentId];
    if (parent)
      createDocument({ parentId, scope: parent.scope ?? 'personal', teamId: parent.teamId });
  };

  const toggleSection = (key: string) => {
    setSectionOpen((prev) => ({ ...prev, [key]: prev[key] === false }));
  };

  useEffect(() => {
    if (!userMenu) return;
    const handler = (e: MouseEvent) => {
      if (
        userMenuRef.current &&
        !userMenuRef.current.contains(e.target as Node) &&
        !menuRef.current?.contains(e.target as Node)
      ) {
        setUserMenu(false);
      }
    };
    document.addEventListener('mousedown', handler);
    const close = () => setUserMenu(false);
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        setUserMenu(false);
        userMenuRef.current?.focus();
      }
    };
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', close);
    };
  }, [userMenu]);

  const handleContextMenu = (e: React.MouseEvent, item: TreeNode) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, item });
  };

  const closeMenu = () => setMenu(null);
  const closeModal = useCallback(() => setModal(null), []);

  const handleRename = async (newName: string, item: TreeNode) => {
    if (newName === item.title) return;
    try {
      await api.updatePage(item.id, { title: newName });
      onRefresh();
    } catch (e) {
      console.error('Failed to rename', e);
    }
  };

  const handleDelete = async (item: TreeNode) => {
    try {
      await api.deletePage(item.id);
      onRefresh();
      navigate('/');
    } catch (e) {
      console.error('Failed to delete', e);
    }
  };

  const findNodeInTree = (tree: TreeNode[], id: string): TreeNode | null => {
    for (const node of tree) {
      if (node.id === id) return node;
      const found = findNodeInTree(node.children || [], id);
      if (found) return found;
    }
    return null;
  };

  const getSiblings = (targetId: string): TreeNode[] => {
    const findParentList = (tree: TreeNode[], id: string): TreeNode[] | null => {
      for (const node of tree) {
        if (node.id === id) return tree;
        const found = findParentList(node.children || [], id);
        if (found) return found;
      }
      return null;
    };
    // Search personal tree
    const pList = findParentList(personalTree, targetId);
    if (pList) return pList;
    // Search team trees
    for (const tid of Object.keys(teamTrees)) {
      const tList = findParentList(teamTrees[tid] || [], targetId);
      if (tList) return tList;
    }
    return [];
  };

  const wouldCreateCycle = (draggedId: string, nextParentId: string | null) => {
    let cursor = nextParentId;
    const visited = new Set<string>();
    while (cursor) {
      if (cursor === draggedId) return true;
      if (visited.has(cursor)) return true;
      visited.add(cursor);
      cursor = pages[cursor]?.parentId || null;
    }
    return false;
  };

  const handleDropItem = async (
    draggedId: string,
    targetId: string,
    position: 'before' | 'after' | 'inside',
  ) => {
    const targetPage = pages[targetId];
    if (!targetPage) return;

    let parentId: string | null;
    let order: number;

    if (position === 'inside') {
      parentId = targetId;
      const target =
        findNodeInTree(personalTree, targetId) ||
        Object.values(teamTrees).reduce<TreeNode | null>(
          (acc, tree) => acc || findNodeInTree(tree, targetId),
          null,
        );
      order = target?.children?.length ?? 0;
    } else {
      parentId = targetPage.parentId;
      const siblings = getSiblings(targetId);
      const targetIndex = siblings.findIndex((s) => s.id === targetId);
      const draggedIndex = siblings.findIndex((s) => s.id === draggedId);

      // Server excludes dragged item from siblings before inserting.
      // If dragged is before target in the same list, adjust index down by 1.
      let adjusted = targetIndex;
      if (draggedIndex !== -1 && draggedIndex < targetIndex) {
        adjusted = targetIndex - 1;
      }
      order = position === 'before' ? adjusted : adjusted + 1;
    }

    if (wouldCreateCycle(draggedId, parentId)) {
      alert(t('sidebar.invalidMove'));
      return;
    }

    try {
      await api.reorderPage(draggedId, parentId, order);
      onRefresh();
    } catch (e) {
      alert(e instanceof Error ? e.message : t('sidebar.reorderFailed'));
      console.error('Failed to reorder', e);
    }
  };

  const handleInviteTeam = async (username: string, teamId: string) => {
    try {
      await api.inviteToTeam(teamId, username);
      alert(t('sidebar.inviteSent'));
    } catch (e) {
      alert(e instanceof Error ? e.message : t('sidebar.inviteFailed'));
    }
  };

  // Favorite pages
  const activeFavorites = favorites.map((id) => pages[id]).filter((page) => page && !page.archived);
  const favPages = activeFavorites.slice(0, libraryPreferences?.favoriteLimit || 100);
  const sidebarSections = libraryPreferences?.sidebarSections;
  const sharedPages = sharedTree.filter((page) => !page.archived);
  const personalPages = personalTree.filter((page) => !page.archived);

  const toolbar = (
    <div className="sidebar-toolbar">
      <div className="sidebar-search-row">
        <button type="button" className="sidebar-search-button" onClick={onSearchOpen} aria-label={t('sidebar.search')}>
          <span>{t('sidebar.searchPrompt')}</span>
          <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl+K'}</kbd>
        </button>
        {onCloseNavigation && (
          <button type="button" className="workspace-nav-close" data-workspace-navigation-close=""
            aria-label={t('sidebar.dismissNavigation')} onClick={() => onCloseNavigation()}>
            <X size={18} aria-hidden="true" />
          </button>
        )}
      </div>
      <SidebarTabsBar />

      {workspace.active.role !== 'guest' && (
        <div className="sidebar-new-page">
          <button
            type="button"
            className="sidebar-action-btn"
            disabled={creation.creating}
            onClick={() => createDocument()}
          >
            <SquarePen size={16} aria-hidden="true" />
            {t('sidebar.newPage')}
          </button>
        </div>
      )}
      {creation.error && (
        <div className="sidebar-creation-error" role="alert">
          {creation.error}
          <br />
          <button
            type="button"
            disabled={creation.creating}
            onClick={() => void creation.retry().catch(() => {})}
          >
            {t('creation.retry')}
          </button>
        </div>
      )}
      <div className="sidebar-actions">
        <NavLink to="/" end className="sidebar-action-btn sidebar-home-link">
          <House size={16} aria-hidden="true" />
          {t('sidebar.layout.workspaceHome')}
        </NavLink>
        <InboxNav />
        <NavLink to="/library" className="sidebar-action-btn sidebar-library-link" data-library-nav="">
          <LibraryBig size={16} aria-hidden="true" />{t('library.title')}
        </NavLink>
        {isAdmin && (
          <Link to="/admin" className="sidebar-action-btn">
            <ShieldCheck size={16} aria-hidden="true" />
            {t('workspace.admin')}
          </Link>
        )}
      </div>
    </div>
  );
  const navigation = (
    <div className="sidebar-nav" id="workspace-side-tab-panel" role="tabpanel" aria-labelledby={`workspace-side-tab-${activeTab}`}>
      <SidebarPinnedViews />
      {activeTab === 'home' && <>
      {/* Favorites */}
      {sidebarSections?.favorites !== false && favPages.length > 0 && (
        <div className="sidebar-section" data-sidebar-library-section="favorites">
          <div className="sidebar-section-title">{t('sidebar.favorites')}</div>
          <ul>
            {favPages.map((p) =>
              p.type === 'database' ? (
                <SidebarItem key={p.id} item={{ ...p, children: [] }} depth={0} />
              ) : (
                <li key={p.id}>
                  <Link to={`/${p.id}`} className="sidebar-item-link">
                    <span className="sidebar-item-icon">{p.icon ? <PageIconMark icon={p.icon} /> : <PageIcon />}</span>
                    <span className="sidebar-item-label">{p.title || t('common.untitled')}</span>
                  </Link>
                </li>
              ),
            )}
          </ul>
          {activeFavorites.length > favPages.length && <Link className="sidebar-item-link sidebar-library-more"
            to="/library/favorites">{t('library.moreFavorites')}</Link>}
        </div>
      )}

      {sidebarSections?.favorites !== false && favPages.length > 0 && <div className="sidebar-divider" />}

      {sidebarSections?.shared !== false && sharedPages.length > 0 && (
        <div className="sidebar-section" data-sidebar-library-section="shared">
          <div className="sidebar-section-title">{t('sharing.sharedWithMe')}</div>
          <ul>
            {sharedPages.map((item) =>
              item.type === 'database' ? (
                <SidebarItem key={item.id} item={{ ...item, children: [] }} depth={0} />
              ) : (
                <li key={item.id}>
                  <Link to={`/${item.id}`} className="sidebar-item-link">
                    <span className="sidebar-item-icon">{item.icon ? <PageIconMark icon={item.icon} /> : <PageIcon />}</span>
                    <span className="sidebar-item-label">{item.title || t('common.untitled')}</span>
                  </Link>
                </li>
              ),
            )}
          </ul>
        </div>
      )}
      {sidebarSections?.teamspaces !== false && teams.length > 0 &&
        <div className="sidebar-team-label">{t('library.teamspaces')}</div>}
      {/* Team pages */}
      {sidebarSections?.teamspaces !== false && teams.map((team) => (
        <div className="sidebar-section" key={team.id} data-sidebar-library-section="teamspaces">
          <div className="sidebar-section-title" onClick={() => toggleSection(team.id)}>
            <span className="sidebar-section-left">
              <House size={16} aria-hidden="true" />
              {team.isDefault && team.name === 'General' ? t('workspace.sharedPages') : team.name}
              <svg
                className={`sidebar-section-chevron-right ${sectionOpen[team.id] !== false ? 'open' : ''}`}
                width="10"
                height="10"
                viewBox="0 0 10 10"
                fill="none"
              >
                <path
                  d="M3.5 2L6.5 5L3.5 8"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <button
              type="button"
              className="sidebar-section-add"
              disabled={creation.creating}
              aria-label={t('creation.addTo', { location: team.name })}
              onClick={(e) => {
                e.stopPropagation();
                createDocument({ scope: 'team', teamId: team.id });
              }}
            >
              +
            </button>
          </div>
          {sectionOpen[team.id] !== false && (
            <>
              <ul>
                {(teamTrees[team.id] || []).filter((page) => !page.archived).map((item) => (
                  <SidebarItem
                    key={item.id}
                    item={item}
                    depth={0}
                    onContextMenu={handleContextMenu}
                    onDropItem={handleDropItem}
                    onNewSubPage={createChildDocument}
                  />
                ))}
              </ul>
              <button type="button" className="sidebar-empty-add sidebar-team-add"
                disabled={creation.creating} onClick={() => createDocument({ scope: 'team', teamId: team.id })}>
                +　{t('sidebar.teamAdd')}
              </button>
              <button
                className="sidebar-team-action"
                onClick={() => setModal({ type: 'inviteTeam', teamId: team.id })}
              >
                {t('sidebar.inviteMember')}
              </button>
            </>
          )}
        </div>
      ))}
      {/* Personal pages */}
      {workspace.active.role !== 'guest' && sidebarSections?.private !== false && (
        <div className="sidebar-section" data-sidebar-library-section="private">
          <div className="sidebar-section-title" onClick={() => toggleSection('personal')}>
            <span className="sidebar-section-left">
              {t('sidebar.personalPages')}
              <svg
                className={`sidebar-section-chevron-right ${sectionOpen.personal !== false ? 'open' : ''}`}
                width="10"
                height="10"
                viewBox="0 0 10 10"
                fill="none"
              >
                <path
                  d="M3.5 2L6.5 5L3.5 8"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <button
              type="button"
              className="sidebar-section-add"
              disabled={creation.creating}
              aria-label={t('creation.addTo', { location: t('sidebar.personalPages') })}
              onClick={(e) => {
                e.stopPropagation();
                createDocument({ scope: 'personal' });
              }}
            >
              +
            </button>
          </div>
          {sectionOpen.personal !== false &&
            (personalPages.length > 0 ? (
              <ul>
                {personalPages.map((item) => (
                  <SidebarItem
                    key={item.id}
                    item={item}
                    depth={0}
                    onContextMenu={handleContextMenu}
                    onDropItem={handleDropItem}
                    onNewSubPage={createChildDocument}
                  />
                ))}
              </ul>
            ) : (
              <button
                type="button"
                className="sidebar-empty-add"
                disabled={creation.creating}
                onClick={() => createDocument({ scope: 'personal' })}
              >
                {t('sidebar.createNewPage')}
              </button>
            ))}
        </div>
      )}
      </>}
    </div>
  );

  return (
    <nav id={workspaceNavigationId} className="sidebar" ref={navigationRef} inert={inert} aria-label={t('sidebar.navigation')}>
      {toolbar}
      {navigation}
      <div className="sidebar-workspace-row">
        <button
          type="button"
          className="sidebar-header-btn"
          aria-label={t('workspace.switcher')}
          aria-haspopup="dialog"
          aria-expanded={userMenu}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setMenuAnchor({ top: rect.top - 3, left: rect.left });
            setUserMenu((v) => !v);
            void workspace.refresh().catch(() => {});
          }}
          ref={userMenuRef}
        >
          <span className="sidebar-icon" aria-hidden="true">
            {Array.from(workspace.active.name)[0]}
          </span>
          <span className="sidebar-title">{workspace.active.name}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        <Link to="/trash" className="sidebar-action-btn" aria-label={t('sidebar.trash')} title={t('sidebar.trash')} style={{ textDecoration: 'none' }} onClick={(event) => {
          if (!onTrashOpen || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
              event.shiftKey || event.altKey) return;
          event.preventDefault();
          onTrashOpen(event.currentTarget);
        }}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
            <path d="M2.5 4.5h11" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
            <path
              d="M6.5 2.5h3a1 1 0 011 1v1h-5v-1a1 1 0 011-1z"
              stroke="currentColor"
              strokeWidth="1.25"
            />
            <path
              d="M4 4.5l.5 8.5a1 1 0 001 1h5a1 1 0 001-1l.5-8.5"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M6.5 7v4M9.5 7v4"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
          </svg>
        </Link>
        {onToggleTheme && (
          <button className="sidebar-action-btn" onClick={onToggleTheme}
            aria-label={theme === 'dark' ? t('sidebar.lightMode') : t('sidebar.darkMode')}
            title={theme === 'dark' ? t('sidebar.lightMode') : t('sidebar.darkMode')}>
            {theme === 'dark' ? (
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <circle cx="8" cy="8" r="3.5" stroke="currentColor" strokeWidth="1.25" />
                <path
                  d="M8 2v1.5M8 12.5V14M2 8h1.5M12.5 8H14M3.75 3.75l1.06 1.06M11.19 11.19l1.06 1.06M3.75 12.25l1.06-1.06M11.19 4.81l1.06-1.06"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                />
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path
                  d="M13.5 9.5a5.5 5.5 0 01-7-7 5.5 5.5 0 107 7z"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </button>
        )}
      </div>
      {userMenu &&
        user &&
        createPortal(
          <WorkspaceMenu
            user={user}
            anchor={menuAnchor}
            menuRef={menuRef}
            onClose={(restore) => {
              setUserMenu(false);
              if (restore) userMenuRef.current?.focus();
            }}
            onOpenSettings={() => setShowSettings(true)}
          />,
          document.body,
        )}


      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          item={menu.item}
          onClose={closeMenu}
          onNewPage={() => {
            createChildDocument(menu.item.id);
            closeMenu();
          }}
          onRename={() => {
            setModal({ type: 'rename', item: menu.item });
            closeMenu();
          }}
          onDelete={() => {
            setModal({ type: 'delete', item: menu.item });
            closeMenu();
          }}
        />
      )}

      <InputModal
        open={modal?.type === 'rename'}
        title={t('sidebar.renameTitle')}
        placeholder={t('sidebar.newNamePlaceholder')}
        defaultValue={modal?.type === 'rename' ? modal.item.title : ''}
        onConfirm={(newName) => {
          if (modal?.type === 'rename') handleRename(newName, modal.item);
        }}
        onClose={closeModal}
      />
      <ConfirmModal
        open={modal?.type === 'delete'}
        title={t('sidebar.deleteTitle')}
        message={
          modal?.type === 'delete'
            ? t('sidebar.deleteConfirmMessage', { title: modal.item.title || t('common.untitled') })
            : ''
        }
        danger
        onConfirm={() => {
          if (modal?.type === 'delete') handleDelete(modal.item);
        }}
        onClose={closeModal}
      />
      <InputModal
        open={modal?.type === 'inviteTeam'}
        title={t('sidebar.inviteTitle')}
        placeholder={t('sidebar.usernamePlaceholder')}
        onConfirm={(username) => {
          if (modal?.type === 'inviteTeam') handleInviteTeam(username, modal.teamId);
        }}
        onClose={closeModal}
      />

      <SettingsModal open={showSettings} onClose={() => setShowSettings(false)} />
    </nav>
  );
}
