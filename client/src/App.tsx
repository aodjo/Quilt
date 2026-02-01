import { useState, useEffect, useCallback, createContext, useContext } from 'react';
import { BrowserRouter, Routes, Route, useParams, useNavigate } from 'react-router-dom';
import { Sidebar } from './components/Sidebar';
import { Editor } from './components/Editor';
import { DatabaseView } from './components/DatabaseView';
import { TrashView } from './components/TrashView';
import { LoginPage } from './components/LoginPage';
import { SearchDialog } from './components/SearchDialog';
import { usePages } from './hooks/usePages';
import { useTheme } from './hooks/useTheme';
import type { Page, User, Team } from './lib/api';
import * as api from './lib/api';
import './App.css';

// Context
interface AppContextValue {
  user: User | null;
  refreshUser: () => void;
  pages: Record<string, Page>;
  favorites: string[];
  teams: Team[];
  updatePage: (id: string, fields: Partial<Page>) => Promise<void>;
  toggleFavorite: (pageId: string) => Promise<void>;
  theme: 'light' | 'dark';
  refreshPages: () => void;
}

const AppContext = createContext<AppContextValue>({
  user: null,
  refreshUser: () => {},
  pages: {},
  favorites: [],
  teams: [],
  updatePage: async () => {},
  toggleFavorite: async () => {},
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

  return <Editor key={pageId} pageId={pageId} onRefresh={onRefresh} />;
}

function HomePage() {
  const { user } = useAppContext();
  const navigate = useNavigate();

  return (
    <div className="page">
      <div className="home-welcome">
        <h1>👋 안녕하세요, {user?.username || ''}님</h1>
        <p>사이드바에서 페이지를 선택하거나 새로 만들어 보세요.</p>
        <div className="home-actions">
          <button className="home-action-btn" onClick={async () => {
            try {
              const page = await api.createPage({ type: 'doc' });
              navigate(`/${page.id}`);
            } catch {}
          }}>+ 새 페이지</button>
        </div>
      </div>
    </div>
  );
}

function LoginRedirect() {
  const navigate = useNavigate();
  useEffect(() => { navigate('/login', { replace: true }); }, [navigate]);
  return null;
}

function AuthenticatedApp({ user, refreshUser, theme, toggleTheme }: { user: User; refreshUser: () => void; theme: 'light' | 'dark'; toggleTheme: () => void }) {
  const [searchOpen, setSearchOpen] = useState(false);
  const { personalTree, teamTrees, pages, favorites, teams, refresh } = usePages();

  const updatePage = useCallback(async (id: string, fields: Partial<Page>) => {
    try {
      await api.updatePage(id, fields);
      refresh();
    } catch (e) {
      console.error('Failed to update page', e);
    }
  }, [refresh]);

  const handleToggleFavorite = useCallback(async (pageId: string) => {
    try {
      await api.toggleFavorite(pageId);
      refresh();
    } catch (e) {
      console.error('Failed to toggle favorite', e);
    }
  }, [refresh]);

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

  return (
    <AppContext.Provider value={{ user, refreshUser, pages, favorites, teams, updatePage, toggleFavorite: handleToggleFavorite, theme, refreshPages: refresh }}>
      <div className="app-layout">
        <Sidebar
          personalTree={personalTree}
          teamTrees={teamTrees}
          onRefresh={refresh}
          user={user}
          onSearchOpen={() => setSearchOpen(true)}
          theme={theme}
          onToggleTheme={toggleTheme}
        />
        <main className="main">
          <Routes>
            <Route path="/trash" element={<TrashView onRestored={refresh} />} />
            <Route path="/:pageId" element={<PageContent pages={pages} onRefresh={refresh} />} />
            <Route path="/" element={<HomePage />} />
          </Routes>
        </main>
        <SearchDialog open={searchOpen} onClose={closeSearch} />
      </div>
    </AppContext.Provider>
  );
}

export default function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [mustChangePassword, setMustChangePassword] = useState(false);
  const { theme, toggleTheme } = useTheme();

  const refreshUser = useCallback(() => {
    api.fetchMe()
      .then(data => {
        setUser(data.user);
        setMustChangePassword(!!data.mustChangePassword);
      })
      .catch(() => setUser(null));
  }, []);

  useEffect(() => {
    refreshUser();
  }, [refreshUser]);

  if (user === undefined) {
    return (
      <div className="app-loading">
        <div className="app-loading-spinner" />
      </div>
    );
  }

  // If logged in but must change password, redirect to login page
  // (LoginPage handles the password change flow after login)
  const needsPasswordChange = user && mustChangePassword;

  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/*" element={
          user && !needsPasswordChange
            ? <AuthenticatedApp user={user} refreshUser={refreshUser} theme={theme} toggleTheme={toggleTheme} />
            : <LoginRedirect />
        } />
      </Routes>
    </BrowserRouter>
  );
}
