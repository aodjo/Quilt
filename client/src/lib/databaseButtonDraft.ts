import {
  databaseButtonConfirmations,
  databaseButtonCreations,
  databaseButtonOpenings,
  databaseButtonRowEdits,
  databaseButtonSteps,
  databaseButtonVariableNames,
} from '../../../worker/src/lib/database-button';
import {
  MAX_BUTTON_CONFIRMATIONS,
  MAX_BUTTON_OPEN_ACTIONS,
  MAX_BUTTON_PAGE_CREATE_ACTIONS,
  MAX_BUTTON_PAGE_EDIT_ACTIONS,
  MAX_BUTTON_ROW_EDIT_ACTIONS,
  MAX_BUTTON_VARIABLES,
  type DbButtonSettings,
  type DbButtonStep,
} from '../../../worker/src/lib/database-types';

interface ButtonStepCopy {
  step: DbButtonStep;
  patch: Partial<DbButtonSettings>;
}

export function prepareButtonStepCopy(
  settings: DbButtonSettings,
  step: DbButtonStep,
  copyName: (name: string, number: number) => string,
): (() => ButtonStepCopy) | undefined {
  const confirmations = databaseButtonConfirmations(settings);
  const confirmation = confirmations.get(step);
  if (confirmation && confirmations.size < MAX_BUTTON_CONFIRMATIONS) return () => {
    const id = crypto.randomUUID();
    return { step: `confirm:${id}`, patch: { confirmations: [...(settings.confirmations ?? []), { id, ...structuredClone(confirmation) }] } };
  };

  const rowEdits = databaseButtonRowEdits(settings);
  const edits = rowEdits.get(step);
  if (edits && rowEdits.size < MAX_BUTTON_ROW_EDIT_ACTIONS) return () => {
    const id = crypto.randomUUID();
    return { step: `editRow:${id}`, patch: { rowEdits: [...(settings.rowEdits ?? []), { id, edits: structuredClone(edits) }] } };
  };

  const creations = databaseButtonCreations(settings);
  const creation = creations.get(step);
  if (creation && creations.size < MAX_BUTTON_PAGE_CREATE_ACTIONS) return () => {
    const id = crypto.randomUUID();
    return { step: `createPage:${id}`, patch: { createPages: [...(settings.createPages ?? []), { ...structuredClone(creation), id }] } };
  };

  const openings = databaseButtonOpenings(settings);
  const target = openings.get(step);
  if (target && target.kind !== 'url' && openings.size < MAX_BUTTON_OPEN_ACTIONS) return () => {
    const id = crypto.randomUUID();
    return { step: `openPage:${id}`, patch: { openPages: [...(settings.openPages ?? []), { id, target: structuredClone(target) }] } };
  };

  if (step.startsWith('editPages:')) {
    const actions = settings.editPages ?? [];
    const action = actions[Number(step.slice('editPages:'.length))];
    if (action && actions.length < MAX_BUTTON_PAGE_EDIT_ACTIONS) return () => ({
      step: `editPages:${actions.length}`, patch: { editPages: [...actions, structuredClone(action)] },
    });
  }

  if (step.startsWith('variables:')) {
    const groups = settings.variables ?? [];
    const group = groups[Number(step.slice('variables:'.length))];
    const variables = groups.flat();
    if (group && variables.length + group.length <= MAX_BUTTON_VARIABLES) return () => {
      const names = databaseButtonVariableNames(variables);
      const cloned = group.map((entry) => {
        const id = crypto.randomUUID();
        names.add(id);
        let number = 0;
        let name: string;
        do {
          number++;
          const limit = 100 - copyName('', number).length;
          name = copyName(entry.name.slice(0, limit).trimEnd(), number).trim();
        } while (names.has(name));
        names.add(name);
        return { ...structuredClone(entry), id, name };
      });
      return { step: `variables:${groups.length}`, patch: { variables: [...groups, cloned] } };
    };
  }
}

export function removeButtonStep(settings: DbButtonSettings, step: DbButtonStep): DbButtonSettings {
  const order = databaseButtonSteps(settings).filter((key) => key !== step);
  if (step === 'confirm') return { ...settings, confirm: undefined, order };
  if (step === 'editRow') return { ...settings, edits: undefined, order };
  if (step === 'create') return { ...settings, create: undefined, order };
  if (step === 'open') return { ...settings, open: undefined, order };
  if (step === 'notify') return { ...settings, notify: undefined, order };
  if (step === 'pageIcon') return { ...settings, pageIcon: undefined, order };

  if (step.startsWith('confirm:')) return { ...settings, order,
    confirmations: settings.confirmations?.filter(({ id }) => `confirm:${id}` !== step) };
  if (step.startsWith('editRow:')) return { ...settings, order,
    rowEdits: settings.rowEdits?.filter(({ id }) => `editRow:${id}` !== step) };
  if (step.startsWith('createPage:')) return { ...settings, order,
    createPages: settings.createPages?.filter(({ id }) => `createPage:${id}` !== step) };
  if (step.startsWith('openPage:')) return { ...settings, order,
    openPages: settings.openPages?.filter(({ id }) => `openPage:${id}` !== step) };

  const kind = step.startsWith('editPages:') ? 'editPages' : 'variables';
  const removed = Number(step.slice(kind.length + 1));
  const remaining = order.map((key): DbButtonStep => {
    if (!key.startsWith(`${kind}:`)) return key;
    const index = Number(key.slice(kind.length + 1));
    return `${kind}:${index > removed ? index - 1 : index}`;
  });
  if (kind === 'editPages') return { ...settings, order: remaining,
    editPages: settings.editPages?.filter((_, index) => index !== removed) };
  return { ...settings, order: remaining, variables: settings.variables?.filter((_, index) => index !== removed) };
}
