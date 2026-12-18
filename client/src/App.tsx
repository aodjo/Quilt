import { UpdateNotice } from './components/UpdateNotice';
import { useState, useEffect, useEffectEvent, useCallback, useRef, createContext, useContext } from 'react';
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
import { SidebarLayoutProvider } from './components/SidebarLayoutProvider';
import { Editor } from './components/Editor';
import { DatabaseView } from './components/DatabaseView';
import { DatabaseFormPage } from './components/database/DatabaseForm';
import { isDatabaseFormResponsePath } from './lib/databaseFormPath';
import { LinkedDatabasePage } from './components/database/LinkedDatabaseBlock';
import { DatabaseRowMoveNoticeProvider } from './components/database/DatabaseRowMoveNotice';
import { TrashPopup, TrashView } from './components/TrashView';
import { LoginPage } from './components/LoginPage';
import { AdminDashboardPage } from './components/AdminDashboardPage';
import { SearchDialog } from './components/SearchDialog';
import { LibraryPage } from './components/LibraryPage';
import { InboxPage, InboxPane, InboxProvider } from './components/Inbox';
import { ErrorBoundary } from './components/ErrorBoundary';
import { usePages } from './hooks/usePages';
import { useTheme } from './hooks/useTheme';
import { useLibrary } from './hooks/useLibrary';
import type { Page, User, Team } from './lib/api';
import * as api from './lib/api';
import { useI18n } from './i18n';
import { PublishedPage } from './components/PublishedPage';
import { LinkPage } from './components/LinkPage';
import { PageAccessRequest } from './components/PageAccessRequest';
import { WorkspaceProvider, useWorkspaces } from './workspaces';
import { DatabaseButtonConfirmationProvider } from './components/database/DatabaseButtonConfirmation';
import { DocumentPeek } from './components/DocumentPeek';
import { RelatedRowPeek } from './components/database/RelatedRowPeek';
import { visitPage } from './lib/recentPages';
import { usePageCreation } from './hooks/usePageCreation';
import { WorkspaceNavigationButton } from './components/WorkspaceNavigation';
import { WorkspaceCopyCompletion } from './components/WorkspaceCopyCompletion';
import { WorkspaceNavigationContext, useWorkspaceNavigation } from './hooks/useWorkspaceNavigation';
import { parseDatabaseUniqueId } from '../../worker/src/lib/database-unique-id';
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
  refreshPages: () => Promise<void>;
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
  refreshPages: async () => {},
});

export const useAppContext = () => useContext(AppContext);

function DatabaseIdRoute({ value, workspaceId }: { value: string; workspaceId: string }) {
  const navigate = useNavigate();
  const { t } = useI18n();
  const [failure, setFailure] = useState<{ workspaceId: string; ambiguous: boolean }>();
  useEffect(() => {
    const controller = new AbortController();
    void api.openDatabaseUniqueId(value, workspaceId, controller.signal)
      .then(({ pageId }) => {
        if (!controller.signal.aborted) navigate(`/${pageId}`, { replace: true });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const details = error instanceof api.ApiError ? error.details as { code?: string } | undefined : undefined;
        setFailure({ workspaceId, ambiguous: details?.code === 'ambiguous_database_id' });
      });
    return () => controller.abort();
  }, [value, workspaceId, navigate]);
  return (
    <div className="page">
      <div className="empty">
        {failure?.workspaceId !== workspaceId ? t('common.loading')
          : failure.ambiguous ? t('app.databaseIdAmbiguous') : t('app.pageNotFound')}
      </div>
    </div>
  );
}

function PageContent({
  pages,
  pagesLoading,
  onVisit,
}: {
  pages: Record<string, Page>;
  pagesLoading: boolean;
  onVisit: (id: string) => void;
}) {
  const { pageId } = useParams<{ pageId: string }>();
  const { search } = useLocation();
  const { t } = useI18n();
  const workspace = useWorkspaces();
  const { user, refreshPages } = useAppContext();
  const userId = user?.id;
  const pageExists = !!(pageId && pages[pageId]);
  const [lookup, setLookup] = useState<{ pageId: string; denied: boolean }>();
  const reloadPage = useCallback(() => setLookup(undefined), []);
  useEffect(() => {
    if (!userId || !pageId || !pageExists) return;
    visitPage(userId, workspace.active.id, pageId);
    onVisit(pageId);
  }, [userId, pageId, pageExists, workspace.active.id, onVisit]);

  const syncAccessiblePage = useEffectEvent(async (page: Page) => {
    if (page.workspaceId && page.workspaceId !== workspace.active.id) {
      if (workspace.workspaces.some(({ id }) => id === page.workspaceId)) {
        workspace.select(page.workspaceId, true);
      } else {
        await workspace.refresh(page.workspaceId);
      }
      return;
    }
    await refreshPages();
  });

  useEffect(() => {
    if (!pageId || pagesLoading || pageExists || lookup?.pageId === pageId) return;
    let cancelled = false;
    let denied = false;
    void api
      .fetchPage(pageId)
      .then((page) => {
        if (!cancelled) return syncAccessiblePage(page);
      })
      .catch((error: unknown) => {
        denied = error instanceof api.ApiError && error.status === 403;
      })
      .finally(() => {
        if (!cancelled) setLookup({ pageId, denied });
      });
    return () => {
      cancelled = true;
    };
  }, [pageId, pagesLoading, pageExists, lookup?.pageId]);

  // Unreachable in practice: this component only mounts on /:pageId. Kept as a
  // guard rather than an assertion, since the route could change.
  if (!pageId) return null;

  const page = pages[pageId];
  if (!page) {
    // A direct route can reach a newly shared page before the sidebar tree refreshes.
    if (pagesLoading || lookup?.pageId !== pageId) {
      return (
        <div className="page">
          <div className="empty">{t('common.loading')}</div>
        </div>
      );
    }
    if (lookup.denied && userId) {
      return <PageAccessRequest key={pageId} pageId={pageId} onGranted={reloadPage} />;
    }
    return (
      <div className="page">
        <div className="empty">{t('app.pageNotFound')}</div>
      </div>
    );
  }

  if (page.type === 'database') {
    const linkedView = new URLSearchParams(search).get('linkedView');
    const readOnly = page.permission === 'view' || page.permission === 'comment';
    return linkedView
      ? <LinkedDatabasePage key={linkedView} pageId={pageId} linkId={linkedView} readOnly={readOnly} />
      : <DatabaseView pageId={pageId} readOnly={readOnly} />;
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
  const { pathname } = useLocation();
  useEffect(() => {
    const query = parseDatabaseUniqueId(pathname.slice(1)) || isDatabaseFormResponsePath(pathname)
      ? `?${new URLSearchParams({ redirect: pathname })}` : '';
    navigate(`/login${query}`, { replace: true });
  }, [navigate, pathname]);
  return null;
}

function AuthenticatedApp({
  user,
  isAdmin,
  refreshUser,
  theme,
  toggleTheme,
}: {
  user: User;
  isAdmin: boolean;
  refreshUser: () => void;
  theme: 'light' | 'dark';
  toggleTheme: () => void;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [trashPopup, setTrashPopup] = useState<{
    anchor: DOMRect; opener: HTMLAnchorElement; locationKey: string; workspaceId: string;
  }>();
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
  const { t } = useI18n();
  const { active: workspace } = useWorkspaces();
  const library = useLibrary(workspace.id);
  const libraryRoute = location.pathname === '/library' || location.pathname.startsWith('/library/');
  const navigate = useNavigate();
  if (trashPopup && (trashPopup.locationKey !== location.key || trashPopup.workspaceId !== workspace.id)) setTrashPopup(undefined);
  const navigation = useWorkspaceNavigation(location.key, workspace.id);
  const closeNavigation = navigation.close;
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
      if (!e.defaultPrevented && (e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        closeNavigation(false);
        setTrashPopup(undefined);
        setSearchOpen((v) => !v);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [closeNavigation]);

  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const openTrash = (opener: HTMLAnchorElement) => {
    const anchor = opener.getBoundingClientRect();
    closeNavigation(false);
    if (location.pathname === '/trash') {
      const params = new URLSearchParams(location.search);
      if (params.has('preview')) {
        params.delete('preview');
        navigate({ pathname: '/trash', search: params.toString() }, { replace: true });
      }
      return;
    }
    setTrashPopup({ anchor, opener, locationKey: location.key, workspaceId: workspace.id });
  };
  const closeTrash = () => {
    const opener = trashPopup?.opener;
    setTrashPopup(undefined);
    requestAnimationFrame(() => {
      const trigger = opener?.getClientRects().length && !opener.closest('[inert]') ? opener :
        [...(navigation.main.current?.querySelectorAll<HTMLElement>('[data-workspace-navigation-trigger]') ?? [])]
          .find((element) => element.getClientRects().length);
      trigger?.focus({ preventScroll: true });
    });
  };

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
      <InboxProvider userId={user.id}>
        <WorkspaceNavigationContext.Provider value={navigation}>
          <div className="app-layout" data-workspace-navigation-open={navigation.open || undefined}>
            <SidebarLayoutProvider workspaceId={workspace.id} userId={user.id}>
              <Sidebar
                sharedTree={sharedTree}
                personalTree={personalTree}
                teamTrees={teamTrees}
                libraryPreferences={library.data?.preferences}
                onRefresh={refresh}
                user={user}
                isAdmin={isAdmin}
                onSearchOpen={() => { closeNavigation(false); setSearchOpen(true); }}
                onTrashOpen={openTrash}
                theme={theme}
                onToggleTheme={toggleTheme}
                navigationRef={navigation.sidebar}
                inert={navigation.compact && !navigation.open}
                onCloseNavigation={navigation.open ? closeNavigation : undefined}
              />
              <InboxPane />
              <main ref={navigation.main} className="main" tabIndex={-1} inert={navigation.open}>
                <div className="workspace-nav-fallback"><WorkspaceNavigationButton fallback /></div>
                <WorkspaceCopyCompletion>
                  <DatabaseRowMoveNoticeProvider key={workspace.id} workspaceId={workspace.id} refreshPages={refresh}>
                    {/* Keyed by path so navigating away clears a captured error. */}
                    <ErrorBoundary key={libraryRoute ? '/library' : location.pathname}>
                      <Routes>
                        <Route path="/inbox" element={<InboxPage />} />
                        <Route path="/library/:libraryView?" element={<LibraryPage library={library} pagesLoading={pagesLoading}
                          trees={{ personal: personalTree, shared: sharedTree, teams: teamTrees }} />} />
                        <Route path="/trash" element={<TrashView onRestored={refresh} />} />
                        <Route
                          path="/:pageId"
                          element={parseDatabaseUniqueId(location.pathname.slice(1))
                            ? <DatabaseIdRoute value={location.pathname.slice(1)} workspaceId={workspace.id} />
                            : <PageContent pages={pages} pagesLoading={pagesLoading} onVisit={library.visit} />}
                        />
                        <Route path="/" element={<HomePage />} />
                      </Routes>
                      <DocumentPeek workspaceId={workspace.id} />
                      <RelatedRowPeek workspaceId={workspace.id} />
                    </ErrorBoundary>
                  </DatabaseRowMoveNoticeProvider>
                </WorkspaceCopyCompletion>
                <div className="workspace-credit">
                  Powered by{' '}
                  <a href="https://github.com/aodjo/Quilt" target="_blank" rel="noopener noreferrer">
                    Quilt
                  </a>{' '}
                  v{__APP_VERSION__}
                </div>
              </main>
              {isAdmin && <UpdateNotice key={user.id} />}
              {navigation.open && (
                <button type="button" className="qdb-mobile-backdrop" data-workspace-navigation-backdrop=""
                  tabIndex={-1} aria-label={t('dbx.closeNavigation')} onClick={() => closeNavigation()} />
              )}
              <SearchDialog open={searchOpen} onClose={closeSearch} />
              {trashPopup && <TrashPopup anchor={trashPopup.anchor} onClose={closeTrash} onRestored={refresh} />}
            </SidebarLayoutProvider>
          </div>
        </WorkspaceNavigationContext.Provider>
      </InboxProvider>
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
    !window.location.pathname.startsWith('/l/') &&
    !/^\/forms\/[^/]+$/.test(window.location.pathname)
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
        <DatabaseButtonConfirmationProvider key={user?.id}>
          <Routes>
            <Route path="/s/:slug" element={<PublishedPage sessionReady={user !== undefined} />} />
            <Route path="/l/:pageId" element={<LinkPage user={user ?? null} theme={theme} sessionReady={user !== undefined} />} />
            <Route path="/forms/:databaseId/:viewId" element={user ? <DatabaseFormPage /> : <LoginRedirect />} />
            <Route path="/forms/:publicToken" element={<DatabaseFormPage />} />
            <Route path="/admin/setup" element={user ? <Navigate to="/" replace /> : <LoginPage />} />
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
                  <WorkspaceProvider key={user.id} user={user}>
                    <AuthenticatedApp
                      isAdmin={isAdmin}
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
        </DatabaseButtonConfirmationProvider>
      </ErrorBoundary>
    </BrowserRouter>
  );
}
