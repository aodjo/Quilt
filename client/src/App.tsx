import { useState, useEffect, useCallback, createContext, useContext } from 'react';
import { BrowserRouter, Routes, Route, useParams, useNavigate, useLocation } from 'react-router-dom';
import { Sidebar } from './components/Sidebar';
import { Editor } from './components/Editor';
import { DatabaseView } from './components/DatabaseView';
import { TrashView } from './components/TrashView';
import { LoginPage } from './components/LoginPage';
import { AdminDashboardPage } from './components/AdminDashboardPage';
import { SearchDialog } from './components/SearchDialog';
import { ErrorBoundary } from './components/ErrorBoundary';
import { NoteGlyph } from './components/NoteGlyph';
import { usePages } from './hooks/usePages';
import { useTheme } from './hooks/useTheme';
import type { Page, User, Team } from './lib/api';
import * as api from './lib/api';
import { useI18n } from './i18n';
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

function PageContent({ pages, pagesLoading, onRefresh }: { pages: Record<string, Page>; pagesLoading: boolean; onRefresh: () => void }) {
  const { pageId } = useParams<{ pageId: string }>();
  const { t } = useI18n();

  // Unreachable in practice: this component only mounts on /:pageId. Kept as a
  // guard rather than an assertion, since the route could change.
  if (!pageId) return null;

  const page = pages[pageId];
  if (!page) {
    // The tree is still loading on a hard refresh; don't flash "not found".
    if (pagesLoading) {
      return (
        <div className="page">
          <div className="empty">{t('common.loading')}</div>
        </div>
      );
    }
    return (
      <div className="page">
        <div className="empty">{t('app.pageNotFound')}</div>
      </div>
    );
  }

  if (page.type === 'database') {
    return <DatabaseView pageId={pageId} />;
  }

  return <Editor key={pageId} pageId={pageId} onRefresh={onRefresh} />;
}

function HomePage() {
  const { user, refreshPages } = useAppContext();
  const { t } = useI18n();
  const navigate = useNavigate();

  return (
    <div className="page">
      <div className="home-welcome">
        {/* The note resolves out of cipher on arrival: the app's one promise,
            stated in the same computed-artifact voice as the globe on the
            sign-in screen rather than as another line of prose. */}
        <NoteGlyph />
        <h1>{t('app.homeGreeting', { username: user?.username || '' })}</h1>
        <p>{t('app.homeDescription')}</p>
        <p className="home-assurance">{t('app.homeEncrypted')}</p>
        <div className="home-actions">
          <button className="home-action-btn" onClick={async () => {
            try {
              const page = await api.createPage({ type: 'doc' });
              await refreshPages();
              navigate(`/${page.id}`);
            } catch {}
          }}>{t('app.newPage')}</button>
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
  const { personalTree, teamTrees, pages, favorites, teams, loading: pagesLoading, refresh } = usePages();
  const location = useLocation();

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
          {/* Keyed by path so navigating away clears a captured error. */}
          <ErrorBoundary key={location.pathname}>
            <Routes>
              <Route path="/trash" element={<TrashView onRestored={refresh} />} />
              <Route path="/:pageId" element={<PageContent pages={pages} pagesLoading={pagesLoading} onRefresh={refresh} />} />
              <Route path="/" element={<HomePage />} />
            </Routes>
          </ErrorBoundary>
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
  const isAdminUser = !!user && user.username.toLowerCase() === 'admin';

  return (
    <BrowserRouter>
      <ErrorBoundary>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/*" element={
            user && !needsPasswordChange
              ? (
                isAdminUser
                  ? <AdminDashboardPage />
                  : <AuthenticatedApp user={user} refreshUser={refreshUser} theme={theme} toggleTheme={toggleTheme} />
              )
              : <LoginRedirect />
          } />
        </Routes>
      </ErrorBoundary>
    </BrowserRouter>
  );
}
