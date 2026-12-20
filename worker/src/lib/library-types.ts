export const librarySections = ['teamspaces', 'recents', 'favorites', 'shared', 'private'] as const;
export type LibrarySection = (typeof librarySections)[number];
export type SidebarLibrarySection = Exclude<LibrarySection, 'recents'>;

export interface LibraryPreferences {
  sidebarSections?: Partial<Record<SidebarLibrarySection, boolean>>;
  /** Zero shows all favorites. */
  favoriteLimit?: number;
}

export interface LibraryVisit {
  id: string;
  at: number;
}

export interface LibraryResult {
  preferences: LibraryPreferences;
  recent: LibraryVisit[];
}

export interface ConversionGuard {
  parentId: string;
  pages: { id: string; title: string; content: string }[];
}

export const MAX_LIBRARY_ACTION_PAGES = 100;

export interface LibraryTrashResult {
  trashedIds: string[];
  trashIds: string[];
}
