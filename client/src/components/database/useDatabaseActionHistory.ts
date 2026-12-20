import { createContext, useContext, useMemo, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router-dom';
import { DatabaseActionHistory } from '../../lib/databaseActionHistory';

export const DatabaseActionHistoryContext = createContext<DatabaseActionHistory | null>(null);

export function useDatabaseHistoryScope() {
  const { pathname, search } = useLocation();
  const row = new URLSearchParams(search).get('row');
  return row ? `${pathname}?row=${encodeURIComponent(row)}` : pathname;
}

export function useDatabaseActionHistory() {
  const shared = useContext(DatabaseActionHistoryContext);
  const scope = useDatabaseHistoryScope();
  const local = useMemo(() => shared ? null : new DatabaseActionHistory(scope), [shared, scope]);
  return (shared ?? local)!;
}

export function useDatabaseActionHistoryState(history: DatabaseActionHistory) {
  return useSyncExternalStore(history.subscribe, history.snapshot, history.snapshot);
}
