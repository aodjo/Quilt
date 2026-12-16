import { validateFormula } from './database-formula';
import type { DbButtonConfirmation, DbButtonConfirmationPhase, DbButtonCreatePage, DbButtonEdit, DbButtonOpen, DbButtonPhase, DbButtonSettings, DbButtonStep, DbButtonVariable } from './database-types';

export const databaseButtonCreationStep = (id?: string): DbButtonStep => id === undefined ? 'create' : `createPage:${id}`;

export function databaseButtonCreations(settings: DbButtonSettings) {
  const actions = new Map<DbButtonStep, DbButtonCreatePage & { id?: string }>();
  if (settings.create) actions.set('create', settings.create);
  for (const action of settings.createPages ?? []) actions.set(databaseButtonCreationStep(action.id), action);
  return actions;
}

export function databaseButtonOpenings(settings: DbButtonSettings) {
  const actions = new Map<DbButtonStep, DbButtonOpen>();
  if (settings.open) actions.set('open', settings.open);
  for (const { id, target } of settings.openPages ?? []) actions.set(`openPage:${id}`, target);
  return actions;
}

export function databaseButtonConfirmations(settings: DbButtonSettings) {
  const actions = new Map<DbButtonStep, DbButtonConfirmation>();
  if (settings.confirm) actions.set('confirm', settings.confirm);
  for (const { id, ...action } of settings.confirmations ?? []) actions.set(`confirm:${id}`, action);
  return actions;
}

export function databaseButtonRowEdits(settings: DbButtonSettings) {
  const actions = new Map<DbButtonStep, DbButtonEdit[]>();
  if (settings.edits?.length) actions.set('editRow', settings.edits);
  for (const { id, edits } of settings.rowEdits ?? []) actions.set(`editRow:${id}`, edits);
  return actions;
}

export function databaseButtonEdits(settings: DbButtonSettings) {
  return [...[...databaseButtonRowEdits(settings).values()].flat(), ...[...databaseButtonCreations(settings).values()].flatMap(({ edits }) => edits ?? []),
    ...(settings.editPages?.flatMap(({ edits }) => edits) ?? [])];
}

export function databaseButtonSteps(settings: DbButtonSettings): DbButtonStep[] {
  const defaults: DbButtonStep[] = [];
  defaults.push(...databaseButtonConfirmations(settings).keys());
  settings.variables?.forEach((_, index) => defaults.push(`variables:${index}`));
  defaults.push(...databaseButtonRowEdits(settings).keys());
  settings.editPages?.forEach((_, index) => defaults.push(`editPages:${index}`));
  defaults.push(...databaseButtonCreations(settings).keys());
  if (settings.pageIcon !== undefined) defaults.push('pageIcon');
  if (settings.notify) defaults.push('notify');
  defaults.push(...databaseButtonOpenings(settings).keys());
  if (!settings.order) return defaults;
  const active = settings.order.filter((step) => defaults.includes(step));
  return [...active, ...defaults.filter((step) => !active.includes(step))];
}

interface ButtonExecution {
  steps: DbButtonStep[];
  previousPhase?: DbButtonPhase;
  previousSteps?: DbButtonStep[];
  confirmation?: DbButtonConfirmation;
  nextPhase?: DbButtonConfirmationPhase;
}

export function databaseButtonExecution(settings: DbButtonSettings, phase?: DbButtonPhase): ButtonExecution | undefined {
  const steps = databaseButtonSteps(settings);
  if (settings.confirmations?.length) {
    const confirmations = databaseButtonConfirmations(settings);
    const checkpoints = steps.flatMap((step, index) => confirmations.has(step) ? [index] : []);
    const index = Number(phase?.slice('confirmation:'.length));
    if (!Number.isInteger(index) || index < 0 || index > checkpoints.length || phase !== `confirmation:${index}`) return;
    const start = (checkpoints[index - 1] ?? -1) + 1;
    const end = checkpoints[index];
    const step = end === undefined ? undefined : steps[end];
    return {
      steps: steps.slice(start, end),
      ...(index > 0 && { previousPhase: `confirmation:${index - 1}`, previousSteps: steps.slice(0, start) }),
      ...(step !== undefined && { confirmation: confirmations.get(step), nextPhase: `confirmation:${index + 1}` }),
    };
  }
  const checkpoint = steps.indexOf('confirm');
  if (!databaseButtonNeedsBeforeConfirmation(settings))
    return phase === undefined ? { steps: steps.filter((step) => step !== 'confirm') } : undefined;
  if (phase === 'beforeConfirmation') return { steps: steps.slice(0, checkpoint), confirmation: settings.confirm };
  if (phase === 'afterConfirmation') return {
    steps: steps.slice(checkpoint + 1), previousPhase: 'beforeConfirmation', previousSteps: steps.slice(0, checkpoint),
  };
}

export function databaseButtonUsesSequence(settings?: DbButtonSettings) {
  return !!(settings?.order?.length || settings?.create || settings?.createPages?.length || settings?.notify || settings?.editPages?.length ||
    settings?.openPages?.length || settings?.variables?.length || settings?.pageIcon !== undefined || settings?.confirmations?.length ||
    Array.isArray(settings?.confirm?.message) || settings?.rowEdits?.length ||
    settings?.edits?.some(({ formula, propertyType, mode }) => formula !== undefined || propertyType === 'person' || mode));
}

export function databaseButtonOpeningOrderValid(settings: DbButtonSettings) {
  const openings = databaseButtonOpenings(settings);
  const ordered = databaseButtonSteps(settings).filter((step) => openings.has(step));
  return !ordered.slice(1).some((step) => openings.get(step)?.kind === 'url');
}

export function databaseButtonNeedsBeforeConfirmation(settings: DbButtonSettings) {
  return !!settings.confirm && (Array.isArray(settings.confirm.message) || databaseButtonSteps(settings).indexOf('confirm') > 0);
}

export function databaseButtonVariableNames(variables: readonly DbButtonVariable[]) {
  return new Set(variables.flatMap(({ id, name }) => [id, name.trim()]));
}

export function databaseButtonFormulaVariables(variables: readonly DbButtonVariable[]) {
  return variables.filter(({ formula }) => formula !== undefined);
}

export function databaseButtonVariableScopes(settings: DbButtonSettings) {
  const scopes = new Map<DbButtonStep, readonly DbButtonVariable[]>();
  let defined: DbButtonVariable[] = [];
  for (const step of databaseButtonSteps(settings)) {
    scopes.set(step, defined);
    if (step.startsWith('variables:'))
      defined = [...defined, ...(settings.variables?.[Number(step.slice('variables:'.length))] ?? [])];
  }
  return scopes;
}

export function databaseButtonVariableError(settings: DbButtonSettings): string | null {
  const variables = settings.variables?.flat() ?? [];
  const names = new Set<string>();
  for (const { id, name, formula, page } of variables) {
    const label = name.trim();
    if (!label || (!page && !formula?.trim())) return 'Every variable needs a name and a value.';
    if (page?.kind === 'page' && !page.pageId) return 'Choose the page for the variable.';
    if (names.has(id) || names.has(label)) return 'Variable names and identifiers must be unique.';
    names.add(id);
    names.add(label);
  }
  const creations = databaseButtonCreations(settings);
  const openings = databaseButtonOpenings(settings);
  const confirmations = databaseButtonConfirmations(settings);
  const rowEdits = databaseButtonRowEdits(settings);
  const created = new Set<DbButtonStep>();
  for (const [step, available] of databaseButtonVariableScopes(settings)) {
    const scalar = databaseButtonFormulaVariables(available);
    const scope = databaseButtonVariableNames(scalar);
    const destination = openings.get(step);
    let formulae: string[] = [];
    if (step.startsWith('variables:')) {
      const definitions = settings.variables?.[Number(step.slice('variables:'.length))];
      if (!definitions) return 'Variable action is missing.';
      if (definitions.some(({ page }) => page?.kind === 'created' && !created.has(databaseButtonCreationStep(page.creationId))))
        return 'Add the page before assigning it to a variable.';
      formulae = definitions.flatMap(({ formula }) => formula === undefined ? [] : [formula]);
    } else if (destination) {
      if (destination.kind === 'created' && !created.has(databaseButtonCreationStep(destination.creationId)))
        return 'Add the page before opening it.';
      if (destination.kind === 'variable' && !available.some(({ id, page }) => id === destination.variableId && !!page))
        return 'Define a page variable before opening it.';
    } else if (step === 'notify' || confirmations.has(step)) {
      const message = step === 'notify' ? settings.notify?.message : confirmations.get(step)?.message;
      if (Array.isArray(message)) {
        for (const part of message) {
          if (part.type === 'formula') formulae.push(part.source);
          if (part.type === 'variable' && !scalar.some(({ id }) => id === part.variableId))
            return 'This variable must be defined in an earlier action.';
        }
      }
    } else {
      const edits = rowEdits.get(step) ?? (step.startsWith('editPages:')
        ? settings.editPages?.[Number(step.slice('editPages:'.length))]?.edits : creations.get(step)?.edits);
      formulae = edits?.flatMap(({ formula }) => formula === undefined ? [] : [formula]) ?? [];
    }
    if (creations.has(step)) created.add(step);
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
