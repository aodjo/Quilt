/** Relative edit time, using the units shown in the document toolbar. */
export function editedTime(timestamp: number, now: number, locale: string): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['year', 365 * 86400],
    ['month', 30 * 86400],
    ['day', 86400],
    ['hour', 3600],
    ['minute', 60],
    ['second', 1],
  ];
  const [unit, duration] =
    units.find(([, duration]) => seconds >= duration) ?? units[units.length - 1];
  return new Intl.RelativeTimeFormat(locale, { numeric: 'always' }).format(
    -Math.floor(seconds / duration),
    unit,
  );
}
