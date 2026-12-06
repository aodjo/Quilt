export function databaseFormResponsePath(databaseId: string, viewId: string) {
  return `/forms/${encodeURIComponent(databaseId)}/${encodeURIComponent(viewId)}`;
}

export function publicDatabaseFormResponsePath(token: string) {
  return `/forms/${encodeURIComponent(token)}`;
}

export function isDatabaseFormResponsePath(path: string): boolean {
  return /^\/forms\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_-]{1,120}$/.test(path);
}
