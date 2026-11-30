import { useState, useEffect, useCallback, useRef, createContext, useContext } from 'react';
import {
  BrowserRouter,
  Routes,
  Route,
  Navigate,
  useParams,
  useNavigate,
  useLocation,
} from 'react-router-dom';
import { Sidebar } from './components/Sidebar';
import { Editor } from './components/Editor';
import { DatabaseView } from './components/DatabaseView';
import { TrashView } from './components/TrashView';
import { LoginPage } from './components/LoginPage';
import { AdminDashboardPage } from './components/AdminDashboardPage';
import { SearchDialog } from './components/SearchDialog';
import { ErrorBoundary } from './components/ErrorBoundary';
import { usePages } from './hooks/usePages';
import { useTheme } from './hooks/useTheme';
import type { Page, User, Team } from './lib/api';
import * as api from './lib/api';
import { useI18n } from './i18n';
import { PublishedPage } from './components/PublishedPage';
import { LinkPage } from './components/LinkPage';
import { WorkspaceProvider, useWorkspaces } from './workspaces';
import { visitPage } from './lib/recentPages';
import { usePageCreation } from './hooks/usePageCreation';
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

function PageContent({
  pages,
  pagesLoading,
}: {
  pages: Record<string, Page>;
  pagesLoading: boolean;
}) {
  const { pageId } = useParams<{ pageId: string }>();
  const { t } = useI18n();
  const workspace = useWorkspaces();
  const userId = useAppContext().user?.id;
  const pageExists = !!(pageId && pages[pageId]);
  useEffect(() => {
    if (userId && pageId && pageExists) visitPage(userId, workspace.active.id, pageId);
  }, [userId, pageId, pageExists, workspace.active.id]);
  useEffect(() => {
    if (!pageId || pagesLoading || pages[pageId]) return;
    let cancelled = false;
    void api
      .fetchPage(pageId)
      .then((page) => {
        if (!cancelled && page.workspaceId && page.workspaceId !== workspace.active.id)
          workspace.select(page.workspaceId, true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pageId, pagesLoading, pages, workspace]);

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
    return (
      <DatabaseView
        pageId={pageId}
        readOnly={page.permission === 'view' || page.permission === 'comment'}
      />
    );
  }

  return <Editor key={pageId} pageId={pageId} />;
}

function HomePage() {
  const { user } = useAppContext();
  const { t } = useI18n();
  const workspace = useWorkspaces();
  const creation = usePageCreation();

  return (
    <div className="page">
      <div className="home-welcome">
        <h1>{t('app.homeGreeting', { username: user?.username || '' })}</h1>
        <p>{t('app.homeDescription')}</p>
        {workspace.active.role !== 'guest' && (
          <div className="home-actions">
            <button
              type="button"
              className="home-action-btn"
              disabled={creation.creating}
              onClick={() =>
                void creation.create('doc', { workspaceId: workspace.active.id }).catch(() => {})
              }
            >
              {t('app.newPage')}
            </button>
            <button
              type="button"
              className="home-action-btn"
              disabled={creation.creating}
              onClick={() =>
                void creation
                  .create('database', { workspaceId: workspace.active.id })
                  .catch(() => {})
              }
            >
              {t('creation.newDatabase')}
            </button>
            {creation.error && (
              <p className="page-creation-error" role="alert">
                {creation.error}
                <button
                  type="button"
                  disabled={creation.creating}
                  onClick={() => void creation.retry().catch(() => {})}
                >
                  {t('creation.retry')}
                </button>
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function LoginRedirect() {
  const navigate = useNavigate();
  useEffect(() => {
    navigate('/login', { replace: true });
  }, [navigate]);
  return null;
}

function AuthenticatedApp({
  user,
  refreshUser,
  theme,
  toggleTheme,
}: {
  user: User;
  refreshUser: () => void;
  theme: 'light' | 'dark';
  toggleTheme: () => void;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const {
    sharedTree,
    personalTree,
    teamTrees,
    pages,
    favorites,
    teams,
    loading: pagesLoading,
    refresh,
    previewPage,
    finishPageUpdate,
  } = usePages();
  const location = useLocation();
  const pageUpdates = useRef(new Map<string, { pending: Partial<Page>; done: Promise<void> }>());

  const updatePage = useCallback(
    (id: string, fields: Partial<Page>): Promise<void> => {
      previewPage(id, fields);
      const current = pageUpdates.current.get(id);
      if (current) {
        current.pending = { ...current.pending, ...fields };
        return current.done;
      }
      const entry = { pending: fields, done: Promise.resolve() };
      pageUpdates.current.set(id, entry);
      entry.done = Promise.resolve().then(async () => {
        let failed = false;
        let moved = false;
        while (Object.keys(entry.pending).length) {
          const next = entry.pending;
          entry.pending = {};
          moved ||= 'parentId' in next;
          try {
            const saved = await api.updatePage(id, next);
            previewPage(id, { updatedAt: saved.updatedAt });
          } catch (e) {
            failed = true;
            console.error('Failed to update page', e);
          }
        }
        pageUpdates.current.delete(id);
        finishPageUpdate(id);
        if (failed || moved) await refresh();
      });
      return entry.done;
    },
    [previewPage, finishPageUpdate, refresh],
  );

  const handleToggleFavorite = useCallback(
    async (pageId: string) => {
      try {
        await api.toggleFavorite(pageId);
        refresh();
      } catch (e) {
        console.error('Failed to toggle favorite', e);
      }
    },
    [refresh],
  );

  // Ctrl+K for search
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  const closeSearch = useCallback(() => setSearchOpen(false), []);

  return (
    <AppContext.Provider
      value={{
        user,
        refreshUser,
        pages,
        favorites,
        teams,
        updatePage,
        toggleFavorite: handleToggleFavorite,
        theme,
        refreshPages: refresh,
      }}
    >
      <div className="app-layout">
        <Sidebar
          sharedTree={sharedTree}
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
              <Route
                path="/:pageId"
                element={<PageContent pages={pages} pagesLoading={pagesLoading} />}
              />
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
  // Reported by the server, which checks the signed-in email against the
  // configured administrator. The client cannot derive this — it used to
  // compare the username to 'admin', which put the routing decision on the side
  // of the wire that does not get to make it.
  const [isAdmin, setIsAdmin] = useState(false);
  const { theme, toggleTheme } = useTheme();

  const refreshUser = useCallback(() => {
    api
      .fetchMe()
      .then((data) => {
        setUser(data.user);
        setIsAdmin(!!data.isAdmin);
      })
      .catch(() => setUser(null));
  }, []);

  useEffect(() => {
    refreshUser();
  }, [refreshUser]);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === 'quilt.active-account') window.location.reload();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, []);

  if (
    user === undefined &&
    !window.location.pathname.startsWith('/s/') &&
    !window.location.pathname.startsWith('/l/')
  ) {
    return (
      <div className="app-loading">
        <div className="app-loading-spinner" />
      </div>
    );
  }

  return (
    <BrowserRouter>
      <ErrorBoundary>
        <Routes>
          <Route path="/s/:slug" element={<PublishedPage />} />
          <Route path="/l/:pageId" element={<LinkPage user={user ?? null} theme={theme} />} />
          <Route path="/login" element={<LoginPage />} />
          <Route
            path="/admin"
            element={
              user ? (
                isAdmin ? (
                  <AdminDashboardPage />
                ) : (
                  <Navigate to="/" replace />
                )
              ) : (
                <LoginRedirect />
              )
            }
          />
          <Route
            path="/*"
            element={
              user ? (
                <WorkspaceProvider user={user}>
                  <AuthenticatedApp
                    user={user}
                    refreshUser={refreshUser}
                    theme={theme}
                    toggleTheme={toggleTheme}
                  />
                </WorkspaceProvider>
              ) : (
                <LoginRedirect />
              )
            }
          />
        </Routes>
      </ErrorBoundary>
    </BrowserRouter>
  );
}
