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

export function isDatabaseFormChoice(type: DbProperty['type']): type is 'select' | 'multi_select' {
  return type === 'select' || type === 'multi_select';
}

export function newDatabaseFormQuestion(propertyId: string, type: DbProperty['type']): DbFormQuestion {
  return { propertyId, ...(isDatabaseFormChoice(type) && { choiceDisplay: 'list' }),
    ...(type === 'text' && { longAnswer: false }) };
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
  return questions.flatMap(({ syncPropertyName: _syncPropertyName, ...question }) => {
    const property = propertiesById.get(question.propertyId);
    if (!property || !supportsDatabaseFormQuestion(property.type)) return [];
    return [{
      ...question,
      label: question.label || property.name,
      type: property.type,
      ...(property.options && {
        options: property.options.map(({ id, name, color }) => ({ id, name, color })),
      }),
    }];
  });
}

export function databaseFormResponseSchema(view: DbView, properties: DbProperty[], databaseTitle: string): DbFormResponseSchema {
  return {
    title: view.form?.title || databaseTitle,
    description: view.form?.description,
    questions: databaseFormResponseQuestions(view.form?.questions ?? [], properties),
    ...(view.form?.submitScreen && { submitScreen: view.form.submitScreen }),
  };
}
