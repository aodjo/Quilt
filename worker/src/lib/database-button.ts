import type { DbButtonSettings, DbButtonStep } from './database-types';

export function databaseButtonEdits(settings: DbButtonSettings) {
  return [...(settings.edits ?? []), ...(settings.create?.edits ?? []),
    ...(settings.editPages?.flatMap(({ edits }) => edits) ?? [])];
}

export function databaseButtonSteps(settings: DbButtonSettings): DbButtonStep[] {
  const defaults: DbButtonStep[] = [];
  if (settings.confirm) defaults.push('confirm');
  if (settings.edits?.length) defaults.push('editRow');
  settings.editPages?.forEach((_, index) => defaults.push(`editPages:${index}`));
  if (settings.create) defaults.push('create');
  if (settings.notify) defaults.push('notify');
  if (!settings.order) return defaults;
  const active = settings.order.filter((step) => defaults.includes(step));
  return [...active, ...defaults.filter((step) => !active.includes(step))];
}

export function databaseButtonUsesSequence(settings?: DbButtonSettings) {
  return !!(settings?.order?.length || settings?.create || settings?.notify || settings?.editPages?.length ||
    settings?.edits?.some(({ formula }) => formula !== undefined));
}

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
