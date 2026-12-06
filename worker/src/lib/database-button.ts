import { validateFormula } from './database-formula';
import type { DbButtonSettings, DbButtonStep, DbButtonVariable } from './database-types';

export function databaseButtonEdits(settings: DbButtonSettings) {
  return [...(settings.edits ?? []), ...(settings.create?.edits ?? []),
    ...(settings.editPages?.flatMap(({ edits }) => edits) ?? [])];
}

export function databaseButtonSteps(settings: DbButtonSettings): DbButtonStep[] {
  const defaults: DbButtonStep[] = [];
  if (settings.confirm) defaults.push('confirm');
  settings.variables?.forEach((_, index) => defaults.push(`variables:${index}`));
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
    settings?.variables?.length || settings?.edits?.some(({ formula }) => formula !== undefined));
}

export function databaseButtonVariableNames(variables: readonly DbButtonVariable[]) {
  return new Set(variables.flatMap(({ id, name }) => [id, name.trim()]));
}

export function databaseButtonVariableScopes(settings: DbButtonSettings) {
  const scopes = new Map<DbButtonStep, readonly DbButtonVariable[]>();
  let defined: DbButtonVariable[] = [];
  for (const step of databaseButtonSteps(settings)) {
    scopes.set(step, defined);
    if (step.startsWith('variables:'))
      defined = [...defined, ...settings.variables![Number(step.slice('variables:'.length))]];
  }
  return scopes;
}

export function databaseButtonVariableError(settings: DbButtonSettings): string | null {
  const variables = settings.variables?.flat() ?? [];
  const names = new Set<string>();
  for (const { id, name, formula } of variables) {
    const label = name.trim();
    if (!label || !formula.trim()) return 'Every variable needs a name and a formula.';
    if (names.has(id) || names.has(label)) return 'Variable names and identifiers must be unique.';
    names.add(id);
    names.add(label);
  }
  for (const [step, available] of databaseButtonVariableScopes(settings)) {
    const scope = databaseButtonVariableNames(available);
    let formulae: string[] = [];
    if (step.startsWith('variables:')) formulae = settings.variables![Number(step.slice('variables:'.length))].map(({ formula }) => formula);
    else if (step === 'notify' && Array.isArray(settings.notify?.message)) {
      for (const part of settings.notify.message) {
        if (part.type === 'formula') formulae.push(part.source);
        if (part.type === 'variable' && !available.some(({ id }) => id === part.variableId))
          return 'This variable must be defined in an earlier action.';
      }
    } else {
      const edits = step === 'editRow' ? settings.edits : step === 'create' ? settings.create?.edits :
        step.startsWith('editPages:') ? settings.editPages![Number(step.slice('editPages:'.length))].edits : undefined;
      formulae = edits?.flatMap(({ formula }) => formula === undefined ? [] : [formula]) ?? [];
    }
    for (const formula of formulae) {
      const error = validateFormula(formula, scope);
      if (error) return error;
    }
  }
  return null;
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
