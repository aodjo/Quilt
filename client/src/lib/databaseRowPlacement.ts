const eventName = 'quilt:database-row-placement';

type RowPlacementChange = { workspaceId: string; databaseIds: string[] };

export function notifyDatabaseRowPlacement(workspaceId: string, databaseIds: string[]) {
  window.dispatchEvent(new CustomEvent<RowPlacementChange>(eventName, { detail: { workspaceId, databaseIds } }));
}

export function onDatabaseRowPlacement(workspaceId: string | null, databaseId: string, refresh: () => void) {
  const handle = (event: Event) => {
    const change = (event as CustomEvent<RowPlacementChange>).detail;
    if (change?.workspaceId === workspaceId && change.databaseIds.includes(databaseId)) refresh();
  };
  window.addEventListener(eventName, handle);
  return () => window.removeEventListener(eventName, handle);
}
