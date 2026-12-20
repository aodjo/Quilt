interface Visit {
  id: string;
  at: number;
}
const key = (userId: string, workspaceId: string) => `quilt.search.recent:${userId}:${workspaceId}`;
export function recentPages(userId: string, workspaceId: string): Visit[] {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(key(userId, workspaceId)) ?? '[]');
    return Array.isArray(entries)
      ? entries
          .filter(
            (entry): entry is Visit =>
              !!entry && typeof entry.id === 'string' && Number.isFinite(entry.at),
          )
          .slice(0, 12)
      : [];
  } catch {
    return [];
  }
}
/** Keep IDs only; the server resolves their current visibility when searching. */
export function visitPage(userId: string, workspaceId: string, pageId: string) {
  try {
    localStorage.setItem(
      key(userId, workspaceId),
      JSON.stringify(
        [
          { id: pageId, at: Date.now() },
          ...recentPages(userId, workspaceId).filter((entry) => entry.id !== pageId),
        ].slice(0, 12),
      ),
    );
  } catch {
    /* Optional navigation history. */
  }
}

export function forgetRecentPages(userId: string, workspaceId: string, ids: readonly string[]) {
  const removed = new Set(ids);
  try {
    localStorage.setItem(key(userId, workspaceId), JSON.stringify(recentPages(userId, workspaceId)
      .filter(({ id }) => !removed.has(id))));
  } catch {
    /* Optional navigation history. */
  }
}
