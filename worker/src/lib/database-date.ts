export const DATABASE_DATE_TYPES = ['date', 'created_time', 'last_edited_time'] as const;

export function splitDatabaseDate(value: unknown): [string, string] {
  if (typeof value !== 'string') return ['', ''];
  const slash = value.indexOf('/');
  return slash < 0 ? [value, ''] : [value.slice(0, slash), value.slice(slash + 1)];
}

export function validDatabaseDate(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === value.slice(0, 10)
  );
}
