import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import { fetchDatabaseViewIndex, type DatabaseViewIndex } from '../lib/api';
import { databaseViewPath, databaseViewPreferenceKey, readDatabaseViewPreference } from '../lib/databaseView';
import { useWorkspaces } from '../workspaces';
import './sidebar-database-views.css';

const inFlight = new Map<string, Promise<DatabaseViewIndex>>();

function viewIndex(id: string, key: string): Promise<DatabaseViewIndex> {
  const existing = inFlight.get(key);
  if (existing) return existing;
  const pending = fetchDatabaseViewIndex(id).finally(() => inFlight.delete(key));
  inFlight.set(key, pending);
  return pending;
}

export function SidebarDatabaseViews({ id, indent, isActive, activeViewId }: {
  id: string;
  indent: number;
  isActive: boolean;
  activeViewId: string | null;
}) {
  const { t } = useI18n();
  const actorId = useAppContext().user?.id;
  const { active } = useWorkspaces();
  const workspaceId = active.id;
  const requestKey = JSON.stringify([workspaceId, actorId, id]);
  const [result, setResult] = useState<{ key: string; views: DatabaseViewIndex | null }>();

  useEffect(() => {
    let current = true;
    let lastRequest = 0;
    const refresh = () => {
      lastRequest = Date.now();
      void viewIndex(id, requestKey).then(
        (views) => current && setResult({ key: requestKey, views }),
        () => current && setResult({ key: requestKey, views: null }),
      );
    };
    const invalidate = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== id) return;
      const pending = inFlight.get(requestKey);
      if (pending) {
        const refreshAfterRequest = () => {
          if (current) refresh();
        };
        void pending.then(refreshAfterRequest, refreshAfterRequest);
      } else {
        refresh();
      }
    };
    const refreshOnVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRequest >= 5_000)
        refresh();
    };
    refresh();
    window.addEventListener('focus', refreshOnVisible);
    window.addEventListener('quilt:database-view-index-changed', invalidate);
    const interval = isActive ? window.setInterval(refreshOnVisible, 5_000) : null;
    return () => {
      current = false;
      window.removeEventListener('focus', refreshOnVisible);
      window.removeEventListener('quilt:database-view-index-changed', invalidate);
      if (interval !== null) window.clearInterval(interval);
    };
  }, [id, isActive, requestKey]);

  const index = result?.key === requestKey ? result.views : undefined;
  const requested = isActive
    ? activeViewId ?? readDatabaseViewPreference(databaseViewPreferenceKey(id, actorId, workspaceId))
    : null;
  const selectedViewId = isActive && index
    ? index.views.find((view) => view.id === requested)?.id ?? index.defaultViewId
    : undefined;

  return (
    <li className="sidebar-database-views">
      <ul aria-label={t('dbx.views')} aria-busy={index === undefined}>
        {index === undefined && (
          <li className="sidebar-database-view-status" style={{ paddingLeft: indent }}>
            {t('common.loading')}
          </li>
        )}
        {index === null && (
          <li className="sidebar-database-view-status" style={{ paddingLeft: indent }}>
            {t('dbx.loadFailed')}
          </li>
        )}
        {index?.views.map((view) => (
          <li key={view.id}>
            <Link
              to={databaseViewPath(id, view.id)}
              aria-current={selectedViewId === view.id ? 'step' : undefined}
              className="sidebar-database-view"
              style={{ paddingLeft: indent }}
            >
              <span className="sidebar-database-view-marker" aria-hidden="true" />
              <span className="nav-label">
                {(view.id === 'default' && view.name === 'Table'
                  ? t('dbx.layout.table')
                  : view.name) || t('common.untitled')}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </li>
  );
}
