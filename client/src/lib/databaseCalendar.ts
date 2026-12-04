export function databaseReaderTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function databaseReaderCalendarHeaders() {
  return { 'X-Quilt-Time-Zone': databaseReaderTimeZone() };
}
