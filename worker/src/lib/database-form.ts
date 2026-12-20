import {
  DATABASE_FORM_PROPERTY_TYPES,
  type DbFormChoiceDisplay,
  type DbFormQuestion,
  type DbFormPropertyType,
  type DbFormResponseSchema,
  type DbData,
  type DbProperty,
  type DbView,
} from './database-types';

export function supportsDatabaseFormQuestion(type: DbProperty['type']): type is DbFormPropertyType {
  return DATABASE_FORM_PROPERTY_TYPES.some((supported) => supported === type);
}

export const DATABASE_FORM_QUESTION_TYPES = DATABASE_FORM_PROPERTY_TYPES.filter((type) =>
  type !== 'title' && type !== 'select' && type !== 'relation');

export function supportsPublicFormQuestion(type: DbFormPropertyType, publicRelation = false) {
  return type !== 'person' && (type !== 'relation' || publicRelation);
}

export function isDatabaseFormChoice(type: DbProperty['type']): type is 'select' | 'multi_select' {
  return type === 'select' || type === 'multi_select';
}

export function newDatabaseFormQuestion(propertyId: string, type: DbProperty['type']): DbFormQuestion {
  return { propertyId, ...(isDatabaseFormChoice(type) && { choiceDisplay: 'list' }),
    ...(type === 'text' && { longAnswer: false }) };
}

export function orderDatabaseFormQuestions<T extends DbFormQuestion>(
  questions: readonly T[], optionsFor: (propertyId: string) => readonly { id: string }[] | undefined,
): T[] {
  const byParent = new Map<string | undefined, T[]>();
  for (const question of questions) {
    const parentId = question.showWhen?.propertyId;
    const children = byParent.get(parentId) ?? [];
    children.push(question);
    byParent.set(parentId, children);
  }
  const ordered: T[] = [];
  function append(parentId?: string) {
    const children = byParent.get(parentId) ?? [];
    if (parentId && children.length > 1) {
      const ranks = new Map(optionsFor(parentId)?.map(({ id }, index) => [id, index]));
      const rank = (question: T) => ranks.get(question.showWhen!.optionId) ?? Number.MAX_SAFE_INTEGER;
      children.sort((left, right) => rank(left) - rank(right));
    }
    for (const child of children) {
      ordered.push(child);
      append(child.propertyId);
    }
  }
  append();
  return ordered;
}

export function visibleDatabaseFormQuestions<T extends DbFormQuestion>(
  questions: readonly T[], answers: Readonly<Record<string, unknown>>,
): T[] {
  const visible = new Set<string>();
  return questions.filter(({ propertyId, showWhen }) => {
    if (showWhen) {
      const { propertyId: parentId, optionId } = showWhen;
      if (!visible.has(parentId)) return false;
      const answer = answers[parentId];
      if (Array.isArray(answer) ? !answer.includes(optionId) : answer !== optionId) return false;
    }
    visible.add(propertyId);
    return true;
  });
}

export function databaseFormChoiceDisplay(
  type: DbProperty['type'], display?: DbFormChoiceDisplay,
): DbFormChoiceDisplay {
  return display ?? (type === 'multi_select' ? 'list' : 'dropdown');
}

export function withoutDatabaseFormSharing(view: DbView): DbView {
  if (!view.form?.workspaceResponses) return view;
  return { ...view, form: { ...view.form, workspaceResponses: undefined } };
}

export function withoutDatabaseFormViews(data: DbData): DbData {
  const views = data.views.filter(({ type }) => type !== 'form');
  if (views.length === data.views.length) return data;
  if (!views.length) {
    const original = data.views[0]!;
    const empty: DbView = { id: original.id, type: 'table', name: 'Table', filters: [], filterMode: 'and', sorts: [],
      widths: {}, hiddenProperties: [], propertyOrder: data.schema.properties.map(({ id }) => id) };
    return { ...data, rows: [], views: [empty], defaultViewId: empty.id };
  }
  return { ...data, views, defaultViewId: views.find(({ id }) => id === data.defaultViewId)?.id ?? views[0]!.id };
}

export function databaseFormResponseQuestions(questions: DbFormQuestion[], properties: DbProperty[]) {
  const propertiesById = new Map(properties.map((property) => [property.id, property]));
  return orderDatabaseFormQuestions(questions.flatMap(({ syncPropertyName: _syncPropertyName, ...question }) => {
    const property = propertiesById.get(question.propertyId);
    if (!property || !supportsDatabaseFormQuestion(property.type)) return [];
    return [{
      ...question,
      label: question.label || property.name,
      type: property.type,
      ...(property.relation?.limit === 1 && { maxChoices: 1 }),
      ...(property.options && {
        options: property.options.map(({ id, name, color }) => ({ id, name, color })),
      }),
    }];
  }), (propertyId) => propertiesById.get(propertyId)?.options);
}

export function databaseFormResponseSchema(
  view: DbView, properties: DbProperty[], databaseTitle: string, publicRelations?: ReadonlySet<string>,
): DbFormResponseSchema {
  const questions = databaseFormResponseQuestions(view.form?.questions ?? [], properties);
  return {
    title: view.form?.title || databaseTitle,
    description: view.form?.description,
    ...(view.form?.icon && { icon: view.form.icon }),
    ...(view.form?.cover && { cover: view.form.cover }),
    questions: publicRelations ? questions.filter(({ type, propertyId }) =>
      supportsPublicFormQuestion(type, publicRelations.has(propertyId))) : questions,
    ...(view.form?.submitScreen && { submitScreen: view.form.submitScreen }),
  };
}
