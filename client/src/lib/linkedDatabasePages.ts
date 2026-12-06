import type { Page } from './api';

export const databaseSourceRestored = 'quilt:database-source-restored';
export const linkedDatabaseViewCopied = 'quilt:linked-database-view-copied';

export function notifyLinkedDatabaseViewCopied(linkId: string) {
  window.dispatchEvent(new CustomEvent(linkedDatabaseViewCopied, { detail: linkId }));
}

export function linkedDatabasePages(
  pages: Record<string, Page>,
  type: Page['type'],
  workspaceId: string | null | undefined,
  untitled: string,
  editRequired = false,
) {
  return Object.values(pages)
    .filter(
      (page) =>
        page.type === type &&
        !page.wrappedKey &&
        (page.workspaceId ?? null) === (workspaceId ?? null) &&
        (!editRequired || page.permission === 'edit' || page.permission === 'full'),
    )
    .map((page) => {
      const names = [page.title || untitled];
      const visited = new Set([page.id]);
      let ancestor = page.parentId ? pages[page.parentId] : undefined;
      while (ancestor && !visited.has(ancestor.id)) {
        visited.add(ancestor.id);
        names.unshift(ancestor.title || untitled);
        ancestor = ancestor.parentId ? pages[ancestor.parentId] : undefined;
      }
      return { id: page.id, path: names.join(' / ') };
    })
    .sort((left, right) => left.path.localeCompare(right.path));
}
