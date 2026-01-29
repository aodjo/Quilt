import { SidebarItem } from './SidebarItem';
import { ContextMenu } from './ContextMenu';
import { InputModal, ConfirmModal } from './Modal';
import type { TreeNode } from '../lib/api';
import type { RecentPage } from '../hooks/useRecentDocs';
import { useState, useCallback } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useAppContext } from '../App';
import * as api from '../lib/api';

interface Props {
  tree: TreeNode[];
  onRefresh: () => void;
  user?: { name: string; email: string; avatar: string } | null;
  recent?: RecentPage[];
  onSearchOpen?: () => void;
  theme?: 'light' | 'dark';
  onToggleTheme?: () => void;
}

interface MenuState {
  x: number;
  y: number;
  item: TreeNode;
}

type ModalState =
  | { type: 'newDatabase'; parentId?: string | null }
  | { type: 'rename'; item: TreeNode }
  | { type: 'delete'; item: TreeNode }
  | null;

export function Sidebar({ tree, onRefresh, user, recent = [], onSearchOpen, theme, onToggleTheme }: Props) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const navigate = useNavigate();
  const { pages } = useAppContext();

  const handleContextMenu = (e: React.MouseEvent, item: TreeNode) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, item });
  };

  const closeMenu = () => setMenu(null);
  const closeModal = useCallback(() => setModal(null), []);

  const handleNewPage = async (parentId?: string | null) => {
    try {
      const page = await api.createPage(parentId, 'doc');
      onRefresh();
      navigate(`/${page.id}`);
    } catch (e) {
      console.error('Failed to create page', e);
    }
  };

  const handleNewDatabase = async (name: string, parentId?: string | null) => {
    try {
      const page = await api.createPage(parentId, 'database');
      if (name) await api.updatePage(page.id, { title: name });
      onRefresh();
      navigate(`/${page.id}`);
    } catch (e) {
      console.error('Failed to create database', e);
    }
  };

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

  // Favorites
  const favorites = Object.values(pages).filter(p => p.favorite);

  return (
    <nav className="sidebar">
      <div className="sidebar-header">
        <div className="sidebar-icon">N</div>
        <div className="sidebar-title">Notes</div>
      </div>

      {/* Search */}
      <div className="sidebar-actions">
        <button className="sidebar-action-btn" onClick={onSearchOpen}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <path d="M11.5 11.5L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
            <circle cx="7" cy="7" r="5" stroke="currentColor" strokeWidth="1.5"/>
          </svg>
          검색
          <span className="sidebar-action-kbd">Ctrl+K</span>
        </button>
        <button className="new-page-btn" onClick={() => handleNewPage(null)}>+ 새 페이지</button>
        <button className="new-page-btn" onClick={() => setModal({ type: 'newDatabase' })}>+ 새 데이터베이스</button>
      </div>

      {/* Favorites */}
      {favorites.length > 0 && (
        <div className="sidebar-section">
          <div className="sidebar-section-title">즐겨찾기</div>
          <ul>
            {favorites.map(p => (
              <li key={p.id}>
                <Link to={`/${p.id}`} className="sidebar-item-link">
                  <span className="sidebar-item-icon">{p.icon || '\u2b50'}</span>
                  <span className="sidebar-item-label">{p.title}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Recent Pages */}
      {recent.length > 0 && (
        <div className="sidebar-section">
          <div className="sidebar-section-title">최근 문서</div>
          <ul>
            {recent.slice(0, 5).map(r => {
              const page = pages[r.id];
              const icon = page?.icon;
              return (
                <li key={r.id}>
                  <Link to={`/${r.id}`} className="sidebar-item-link">
                    <span className="sidebar-item-icon">
                      {icon || (
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" style={{ opacity: 0.5 }}>
                          <path d="M4 1v2H3a2 2 0 00-2 2v8a2 2 0 002 2h10a2 2 0 002-2V5a2 2 0 00-2-2h-1V1h-2v2H6V1H4zm-1 5h10v7H3V6z" fill="currentColor"/>
                        </svg>
                      )}
                    </span>
                    <span className="sidebar-item-label">{r.title}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Tree */}
      <div className="sidebar-nav">
        <ul>
          {tree.map(item => (
            <SidebarItem key={item.id} item={item} depth={0} onContextMenu={handleContextMenu} />
          ))}
        </ul>
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          item={menu.item}
          onClose={closeMenu}
          onNewPage={() => { handleNewPage(menu.item.id); closeMenu(); }}
          onRename={() => { setModal({ type: 'rename', item: menu.item }); closeMenu(); }}
          onDelete={() => { setModal({ type: 'delete', item: menu.item }); closeMenu(); }}
        />
      )}

      <InputModal
        open={modal?.type === 'newDatabase'}
        title="새 데이터베이스"
        placeholder="데이터베이스 이름"
        onConfirm={(name) => { if (modal?.type === 'newDatabase') handleNewDatabase(name, modal.parentId); }}
        onClose={closeModal}
      />
      <InputModal
        open={modal?.type === 'rename'}
        title="이름 변경"
        placeholder="새 이름"
        defaultValue={modal?.type === 'rename' ? modal.item.title : ''}
        onConfirm={(newName) => { if (modal?.type === 'rename') handleRename(newName, modal.item); }}
        onClose={closeModal}
      />
      <ConfirmModal
        open={modal?.type === 'delete'}
        title="삭제"
        message={
          modal?.type === 'delete'
            ? `"${modal.item.title}" 페이지를 삭제하시겠습니까?`
            : ''
        }
        danger
        onConfirm={() => { if (modal?.type === 'delete') handleDelete(modal.item); }}
        onClose={closeModal}
      />

      <div className="sidebar-bottom">
        <Link to="/trash" className="sidebar-action-btn" style={{ textDecoration: 'none' }}>
          {'\ud83d\uddd1\ufe0f'} 휴지통
        </Link>
        {onToggleTheme && (
          <button className="sidebar-action-btn" onClick={onToggleTheme}>
            {theme === 'dark' ? '\u2600\ufe0f' : '\ud83c\udf19'} {theme === 'dark' ? '라이트 모드' : '다크 모드'}
          </button>
        )}
      </div>

      {user && (
        <div className="sidebar-user">
          {user.avatar && <img src={user.avatar} alt="" className="sidebar-user-avatar" />}
          <span className="sidebar-user-name">{user.name}</span>
          <button className="sidebar-user-logout" onClick={async () => {
            await api.logout();
            window.location.href = '/login';
          }}>로그아웃</button>
        </div>
      )}
    </nav>
  );
}
