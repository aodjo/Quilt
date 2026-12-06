/** Links opened by a database button always use an explicit web URL. */
export function databaseButtonUrl(value: string): string | null {
  try {
    const address = value.trim();
    if (!/^https?:\/\//i.test(address)) return null;
    const url = new URL(address);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
    return url.href.length <= 2000 ? url.href : null;
  } catch {
    return null;
  }
}
