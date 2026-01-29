import { useState, useEffect, useCallback, createContext, useContext } from 'react';
import { BrowserRouter, Routes, Route, useParams, useNavigate } from 'react-router-dom';
import { Sidebar } from './components/Sidebar';
import { Editor } from './components/Editor';
import { DatabaseView } from './components/DatabaseView';
import { TrashView } from './components/TrashView';
import { LoginPage } from './components/LoginPage';
import { SearchDialog } from './components/SearchDialog';
import { usePages } from './hooks/usePages';
import { useRecentDocs } from './hooks/useRecentDocs';
import { useTheme } from './hooks/useTheme';
import type { Page, TreeNode } from './lib/api';
import * as api from './lib/api';
import './App.css';

// Context
interface AppContextValue {
  pages: Record<string, Page>;
  updatePage: (id: string, fields: Partial<Page>) => Promise<void>;
  addRecent: (id: string, title: string) => void;
  theme: 'light' | 'dark';
  refreshPages: () => void;
}

const AppContext = createContext<AppContextValue>({
  pages: {},
  updatePage: async () => {},
  addRecent: () => {},
  theme: 'light',
  refreshPages: () => {},
});

export const useAppContext = () => useContext(AppContext);

function PageContent({ pages, onRefresh }: { pages: Record<string, Page>; onRefresh: () => void }) {
  const { pageId } = useParams<{ pageId: string }>();

  if (!pageId) return null;

  const page = pages[pageId];
  if (!page) {
    return (
      <div className="page">
        <div className="empty">페이지를 찾을 수 없습니다.</div>
      </div>
    );
  }

  if (page.type === 'database') {
    return <DatabaseView pageId={pageId} />;
  }

  return <Editor pageId={pageId} onRefresh={onRefresh} />;
}

function HomePage({ tree }: { tree: TreeNode[] }) {
  const navigate = useNavigate();

  useEffect(() => {
    if (tree.length > 0) {
      navigate(`/${tree[0].id}`, { replace: true });
    }
  }, [tree, navigate]);

  return (
    <div className="page">
      <div className="empty">페이지를 선택하세요.</div>
    </div>
  );
}

export default function App() {
  const [user, setUser] = useState<any>(undefined);
  const [searchOpen, setSearchOpen] = useState(false);
  const { tree, pages, refresh } = usePages();
  const { recent, addRecent } = useRecentDocs();
  const { theme, toggleTheme } = useTheme();

  const updatePage = useCallback(async (id: string, fields: Partial<Page>) => {
    try {
      await api.updatePage(id, fields);
      refresh();
    } catch (e) {
      console.error('Failed to update page', e);
    }
  }, [refresh]);

  useEffect(() => {
    api.fetchMe()
      .then(data => setUser(data.user))
      .catch(() => setUser(null));
  }, []);

  // Ctrl+K for search
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        setSearchOpen(v => !v);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  const closeSearch = useCallback(() => setSearchOpen(false), []);

  if (user === undefined) {
    return (
      <div className="app-loading">
        <div className="app-loading-spinner" />
      </div>
    );
  }

  return (
    <AppContext.Provider value={{ pages, updatePage, addRecent, theme, refreshPages: refresh }}>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/*" element={
            <div className="app-layout">
              <Sidebar tree={tree} onRefresh={refresh} user={user} recent={recent} onSearchOpen={() => setSearchOpen(true)} theme={theme} onToggleTheme={toggleTheme} />
              <main className="main">
                <Routes>
                  <Route path="/trash" element={<TrashView onRestored={refresh} />} />
                  <Route path="/:pageId" element={<PageContent pages={pages} onRefresh={refresh} />} />
                  <Route path="/" element={<HomePage tree={tree} />} />
                </Routes>
              </main>
              <SearchDialog open={searchOpen} onClose={closeSearch} />
            </div>
          } />
        </Routes>
      </BrowserRouter>
    </AppContext.Provider>
  );
}
