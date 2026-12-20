import type {
  DbAggregation,
  DbRollupAggregation,
  DbButtonConfirmation,
  DbButtonCreatePage,
  DbButtonEdit,
  DbButtonEditPages,
  DbButtonMessage,
  DbButtonMessagePart,
  DbButtonOpen,
  DbButtonSettings,
  DbButtonStep,
  DbButtonVariable,
  DbChartConfig,
  DbConditionalColorRule,
  DbChartGroupScope,
  DbChartSlice,
  DbViewAggregation,
  DbOptionColor,
  DbData,
  DbDependencySettings,
  DbFilter,
  DbFilterExpression,
  DbFormPropertySnapshot,
  DbFormSubmitScreen,
  DbFormView,
  DbGroupMode,
  DbGroupSettings,
  DbMutation,
  DbOption,
  DbProperty,
  DbPropertyType,
  DbRow,
  DbRowLayoutTab,
  DbRowLayoutTabs,
  DbRowOpenMode,
  DbRowPropertyModule,
  DbRowPropertyMovePosition,
  DbRowPropertySection,
  DbStatusFilterTarget,
  DbTemplate,
  DbValue,
  DbView,
} from './database-types';
import { DATABASE_FORM_QUESTION_TYPES, databaseFormResponseSchema, isDatabaseFormChoice, newDatabaseFormQuestion, supportsDatabaseFormQuestion,
  orderDatabaseFormQuestions, visibleDatabaseFormQuestions, withoutDatabaseFormViews } from './database-form';
import { databasePlace, databasePlaceText } from './database-place';
import { validFormCover, validFormIcon } from './database-form-appearance';
import { buttonFormulaOutputError, databaseCalendarDateProperties, validateFormula } from './database-formula';
import { databaseButtonConfirmations, databaseButtonEdits, databaseButtonOpeningOrderValid, databaseButtonRowEdits, databaseButtonSteps, databaseButtonUrl, databaseButtonVariableError } from './database-button';
import { isCompleteDatabaseFilter } from './database-filter-match';
import {
  DATABASE_OPTION_COLORS as COLORS,
  DATABASE_BUTTON_TARGET_TYPES,
  BUTTON_MESSAGE_CONTEXT,
  MAX_BUTTON_CONFIRMATION_LENGTH,
  MAX_BUTTON_CONFIRMATIONS,
  MAX_BUTTON_OPEN_ACTIONS,
  MAX_BUTTON_PAGE_CREATE_ACTIONS,
  MAX_BUTTON_MESSAGE_LENGTH,
  MAX_BUTTON_MESSAGE_PARTS,
  MAX_BUTTON_NOTIFICATION_RECIPIENTS,
  MAX_BUTTON_PAGE_EDIT_ACTIONS,
  MAX_BUTTON_PERSON_TARGETS,
  MAX_BUTTON_ROW_EDIT_ACTIONS,
  MAX_BUTTON_VARIABLES,
  buttonMessageProperty,
  DATABASE_VIEW_TYPES,
  supportsNestedSubItems,
  defaultCalendarHiddenProperties,
  pruneDatabaseSorts,
  withDefaultSubItemFilter,
  MAX_DATABASE_PROPERTIES,
  MAX_DATABASE_PROPERTY_OPTIONS,
  MAX_DATABASE_PROPERTY_NAME_LENGTH,
  DATABASE_FILTER_DEPTH,
  DATABASE_FILTER_LIMIT,
  DATABASE_SORT_LIMIT,
  DATABASE_FILTER_OPERATORS,
  DATABASE_ROW_LAYOUT_FIELDS,
  MAX_DATABASE_ROW_LAYOUT_TABS,
  MAX_DATABASE_ROW_LAYOUT_TAB_NAME_LENGTH,
  MAX_ROW_PINNED_PROPERTIES,
  TIMELINE_LOAD_LIMITS,
  TIMELINE_SCALES,
  FEED_LOAD_LIMITS,
  DASHBOARD_WIDGET_LIMIT,
  DASHBOARD_ROW_WIDGET_LIMIT,
  DASHBOARD_MIN_ROW_HEIGHT,
  DASHBOARD_MAX_ROW_HEIGHT,
  DASHBOARD_MAX_WIDGET_WEIGHT,
  type DbDashboardFilter,
  type DbDashboardRow,
  DATABASE_CHART_TYPES,
  DATABASE_CHART_AGGREGATIONS,
  DATABASE_CHART_SORTS,
  DATABASE_CHART_DATE_BUCKETS,
  DATABASE_CHART_PALETTES,
  DATABASE_CHART_HEIGHTS,
  DATABASE_CHART_DONUT_LABELS,
  DATABASE_CHART_GRID_DIRECTIONS,
} from './database-types';
import { filterConditions, filterUsesValue, pruneFilterExpressions } from './database-filters';
import { localDashboardWidgets } from './database-dashboard';
import {
  DATABASE_CONDITIONAL_COLORS,
  databaseConditionalColorRuleAllowed,
  projectDatabaseConditionalColors,
} from './database-conditional-colors';
import {
  chartAggregations,
  chartDateBucket,
  chartPropertyAllowed,
  chartValueKey,
  defaultChartCategory,
  EMPTY_CHART_GROUP,
  projectChartGroupScopes,
} from './database-chart';
import {
  DATABASE_GROUP_MODES,
  databaseGroupKeyStatus,
  databaseGroupModes,
  databaseGroupMultiMode,
  migrateDatabaseGroupKeys,
  getGroupProperty,
  isBoardGroupProperty,
  isDatabaseGroupRange,
  isDatabaseGroupTimeZone,
  isDateRangeRollup,
  legacyDatabaseGroupWeekStart,
  projectDatabaseGroupSettings,
  supportsDatabaseGrouping,
} from './database-grouping';
import { DATABASE_DATE_TYPES, splitDatabaseDate, validDatabaseDate } from './database-date';
import {
  databaseDateFilterPropertyAllowed,
  isDatabaseDateFilterOperand,
  isDatabaseDateFilterOperator,
  isTypedDatabaseDateFilter,
  normalizeDatabaseDateRange,
  normalizeDatabaseRelativeDate,
} from './database-date-filter';
import {
  DEFAULT_NEW_STATUS_OPTION_ID,
  MAX_DATABASE_STATUS_FILTER_TARGETS,
  databaseStatusValue,
  defaultStatusOptions,
  hasDatabaseStatusFilterTarget,
  isDatabaseStatusCategory,
  statusCategoryForOption,
} from './database-status';
import { isDatabaseIdPrefix, normalizeDatabaseIdPrefix } from './database-unique-id';
import { timelineColumns } from './database-timeline';
import { dependencyOrder, pruneDependencyLinks, rescheduleDatabaseRows, rescheduleDependencies } from './database-dependencies';
import type { Block } from '../../../client/src/lib/editor/block-types';
import { flattenDocumentBlocks, isSafeDocumentLink } from './document-blocks';

export class DatabaseValidationError extends Error {}
export class DatabaseStructureLockedError extends DatabaseValidationError {
  constructor() {
    super('Database structure is locked');
  }
}

export class DatabaseConditionalColorConflictError extends DatabaseValidationError {}
export class DatabaseFormPropertyConflictError extends DatabaseValidationError {}
export class DatabaseTableRowGroupMoveConflictError extends DatabaseValidationError {}
export class DatabaseRelationDisplayConflictError extends DatabaseValidationError {}

export function structureLockedFor(data: Pick<DbData, 'structureLock'>, actorId?: string): boolean {
  return !!data.structureLock &&
    (!actorId || !data.structureLock.unlockedFor?.includes(actorId));
}

export function projectDatabaseStructureLock(data: DbData, actorId?: string): DbData {
  const unlockedFor = data.structureLock?.unlockedFor;
  if (!unlockedFor?.length) return data;
  return {
    ...data,
    structureLock: actorId && unlockedFor.includes(actorId) ? { unlockedFor: [actorId] } : {},
  };
}

export function projectTemplateRow(row: DbRow): DbRow {
  if (row.templateRequestHash === undefined) return row;
  const safe = { ...row };
  delete safe.templateRequestHash;
  return safe;
}

export function projectDatabaseTemplates(data: DbData, includeTemplates = false): DbData {
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const views = Array.isArray(data.views) ? data.views : [];
  const redactRows = rows.some((row) => row?.templateRequestHash !== undefined);
  const redactTemplates = !includeTemplates && (
    data.templates !== undefined || data.defaultTemplateId !== undefined ||
    views.some((view) => view?.defaultTemplateId !== undefined)
  );
  if (!redactRows && !redactTemplates) return data;
  const safe = { ...data };
  if (redactRows) safe.rows = rows.map((row) => row ? projectTemplateRow(row) : row);
  if (redactTemplates) {
    delete safe.templates;
    delete safe.defaultTemplateId;
    if (Array.isArray(data.views))
      safe.views = views.map((view) => {
        if (view?.defaultTemplateId === undefined) return view;
        const sanitized = { ...view };
        delete sanitized.defaultTemplateId;
        return sanitized;
      });
  }
  return safe;
}

export function projectDatabaseRowLayoutTabs(
  data: DbData,
  readable: (tab: DbRowLayoutTab) => boolean = () => false,
): DbData {
  const settings = data.rowLayoutTabs;
  if (!settings) return data;
  const tabs = settings.tabs.filter(readable);
  return tabs.length === settings.tabs.length ? data : { ...data, rowLayoutTabs: { ...settings, tabs } };
}

const fail = (message: string): never => {
  throw new DatabaseValidationError(message);
};
const object = (value: unknown, name: string): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail(`Invalid ${name}`);
const array = (value: unknown, name: string): unknown[] =>
  Array.isArray(value) ? value : fail(`Invalid ${name}`);
const text = (value: unknown, name: string, maximum = 20000): string =>
  typeof value === 'string' && value.length <= maximum ? value : fail(`Invalid ${name}`);
const id = (value: unknown): string =>
  typeof value === 'string' &&
  /^[A-Za-z0-9_-]{1,120}$/.test(value) &&
  !['__proto__', 'constructor', 'prototype'].includes(value) &&
  !Object.hasOwn(Object.prototype, value)
    ? value
    : fail('Invalid identifier');
const unique = (values: string[], name: string) => {
  if (new Set(values).size !== values.length) fail(`Duplicate ${name}`);
  return values;
};

export function normalizeBulkDatabaseRowIds(value: unknown): string[] {
  const selected = array(value, 'selected rows');
  if (!selected.length || selected.length > 10000) fail('Invalid number of selected rows');
  return unique(selected.map(id), 'selected rows');
}

export function normalizeDatabaseHistoryId(value: unknown): string {
  return id(value);
}

export function normalizeDatabasePaste(value: unknown) {
  const action = object(value, 'table paste'), requestId = id(action.requestId);
  const updates = array(action.updates, 'table paste updates');
  const appended = action.append === undefined ? [] : array(action.append, 'table paste rows');
  if ((!updates.length && !appended.length) || updates.length + appended.length > 10000)
    fail('Invalid number of table paste rows');
  const parse = (raw: unknown) => {
    const row = object(raw, 'table paste row');
    const cells = Object.fromEntries(Object.entries(object(row.cells, 'cells')).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0)) as Record<string, DbValue>;
    return { id: id(row.id), cells };
  };
  const edits = updates.map(parse).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  const append = appended.map(parse);
  unique([...edits, ...append].map((row) => row.id), 'table paste rows');
  return {
    type: 'row.paste' as const, requestId, updates: edits, append,
    ...(action.viewId !== undefined && { viewId: id(action.viewId) }),
    ...(action.historyId !== undefined && { historyId: normalizeDatabaseHistoryId(action.historyId) }),
  };
}
const rowPropertySectionName = (value: unknown) =>
  text(value, 'row property section name', 100).trim() || fail('Row property section names cannot be empty');

function chartGroupKey(raw: unknown, dateBucket?: DbChartGroupScope['dateBucket']) {
  const key = text(raw, 'chart group key', 120010);
  if (key === EMPTY_CHART_GROUP) return key;
  if (dateBucket && /^date:(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}$/.test(key)) return key;
  if (!dateBucket && key.startsWith('value:')) {
    try {
      const value: unknown = JSON.parse(key.slice(6));
      if ((typeof value === 'string' || typeof value === 'boolean' ||
           (typeof value === 'number' && Number.isFinite(value))) && chartValueKey(value) === key)
        return key;
    } catch { /* Fall through to the same error for malformed keys. */ }
  }
  return fail('Invalid chart group key');
}

function chartGroupScope(raw: unknown, properties: DbProperty[], role: 'category' | 'series'): DbChartGroupScope {
  const entry = object(raw, 'chart group scope');
  const propertyId = id(entry.propertyId);
  const property = properties.find((item) => item.id === propertyId)
    ?? fail('Unknown chart group property');
  if (!chartPropertyAllowed(property, role)) fail('Unsupported chart group property');
  if (entry.dateBucket !== undefined && !DATABASE_CHART_DATE_BUCKETS.includes(entry.dateBucket as NonNullable<DbChartGroupScope['dateBucket']>))
    fail('Invalid chart group date bucket');
  const dateBucket = chartDateBucket(property, entry.dateBucket as DbChartGroupScope['dateBucket']);
  if (entry.dateBucket !== undefined && entry.dateBucket !== dateBucket)
    fail('Chart group date bucket requires a date property');
  const input = array(entry.keys, 'chart group keys');
  if (input.length > 250) fail('Too many chart groups');
  const keys = unique(input.map((key) => chartGroupKey(key, dateBucket)), 'chart group keys').sort();
  if (keys.reduce((length, key) => length + key.length, 0) > 240000) fail('Chart groups exceed the size limit');
  return { propertyId, ...(dateBucket && { dateBucket }), keys };
}

function removeChartScopeProperty(view: DbView, propertyId: string) {
  if (view.chart?.hiddenCategories?.propertyId === propertyId) delete view.chart.hiddenCategories;
  if (view.chart?.hiddenSeries?.propertyId === propertyId) delete view.chart.hiddenSeries;
  if (view.chartSlices?.some((slice) =>
    [slice.category, slice.series, slice.measure].some((scope) => scope?.propertyId === propertyId),
  )) view.chartSlices = [{ empty: true }];
}
const TYPES: DbPropertyType[] = [
  'title',
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'checkbox',
  'url',
  'email',
  'phone_number',
  'place',
  'person',
  'file',
  'formula',
  'relation',
  'rollup',
  'unique_id',
  'button',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
];
const AGGREGATIONS: DbAggregation[] = [
  'show_original',
  'unique',
  'count',
  'count_values',
  'sum',
  'average',
  'min',
  'max',
  'percent_checked',
  'earliest_date',
  'latest_date',
];
const ROLLUP_AGGREGATIONS: DbRollupAggregation[] = [...AGGREGATIONS, 'date_range'];
const VIEW_AGGREGATIONS: DbViewAggregation[] = [
  ...AGGREGATIONS,
  'count_unique',
  'count_empty',
  'count_not_empty',
  'percent_empty',
  'percent_not_empty',
];
const DERIVED = new Set<DbPropertyType>([
  'formula',
  'rollup',
  'unique_id',
  'button',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
]);
const OPTION_TYPES = new Set<DbPropertyType>(['select', 'multi_select', 'status']);

export function duplicatePropertyName(name: string): string {
  const trimmed = name.trimEnd();
  const lastSpace = trimmed.lastIndexOf(' ');
  const finalWord = trimmed.slice(lastSpace + 1);
  const match = /^\(([1-9][0-9]*)\)$/.exec(finalWord);
  const previous = Number(match?.[1] ?? 0);
  const increment = !!match && Number.isSafeInteger(previous + 1);
  const suffix = `(${increment ? previous + 1 : 1})`;
  const original = increment ? trimmed.slice(0, lastSpace + 1).trimEnd() : trimmed;
  // A maximum-length property name still needs room for the new suffix.
  const base = original.slice(0, MAX_DATABASE_PROPERTY_NAME_LENGTH - suffix.length - 1)
    .replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  return base ? `${base} ${suffix}` : suffix;
}

function stableOption(propertyId: string, name: string): string {
  let hash = 2166136261;
  const source = `${propertyId}:${name}`;
  for (let index = 0; index < source.length; index++)
    hash = Math.imul(hash ^ source.charCodeAt(index), 16777619);
  return `option_${(hash >>> 0).toString(36)}`;
}
function option(
  raw: unknown,
  propertyId: string,
  type: DbPropertyType,
  previousOptions?: ReadonlyMap<string, DbOption>,
): DbOption {
  const value = typeof raw === 'string'
    ? { id: stableOption(propertyId, raw), name: raw, color: 'gray' }
    : object(raw, 'option');
  const color = value.color ?? 'gray';
  if (!COLORS.includes(color as DbOptionColor)) fail('Invalid option color');
  const result = { id: id(value.id), name: text(value.name, 'option name', 200), color: color as DbOptionColor };
  if (type !== 'status') return result;
  const requested = value.statusCategory;
  if (requested !== undefined && !isDatabaseStatusCategory(requested))
    return fail('Invalid status category');
  return {
    ...result,
    statusCategory: requested ?? previousOptions?.get(result.id)?.statusCategory ?? statusCategoryForOption(result),
  };
}
function buttonEdits(raw: unknown): DbButtonEdit[] | undefined {
  if (raw === undefined) return;
  const edits = array(raw, 'button edits');
  if (!edits.length) return;
  if (edits.length > 30) fail('Too many button edits');
  const literal = (raw: unknown): string | number | boolean | null => {
    if (raw === null || typeof raw === 'boolean') return raw;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    return text(raw, 'button value', 20000);
  };
  const result = edits.map((entry): DbButtonEdit => {
    const edit = object(entry, 'button edit');
    const propertyType = edit.propertyType as DbButtonEdit['propertyType'];
    if (!DATABASE_BUTTON_TARGET_TYPES.includes(propertyType)) fail('Invalid button target type');
    const propertyId = id(edit.propertyId);
    if (propertyType === 'person') {
      if (edit.value !== undefined || edit.formula !== undefined || edit.mode !== undefined) return fail('Invalid button people edit');
      const people = object(edit.people, 'button people edit');
      const { mode } = people;
      if (mode !== 'replace' && mode !== 'add' && mode !== 'remove') return fail('Invalid button people edit mode');
      if (people.includeActor !== undefined && typeof people.includeActor !== 'boolean') return fail('Invalid button person target');
      const userIds = unique(array(people.userIds, 'button people targets').map(id), 'button people targets');
      const includeActor = people.includeActor === true;
      const count = userIds.length + Number(includeActor);
      if (count > MAX_BUTTON_PERSON_TARGETS || (mode !== 'replace' && !count)) return fail('Invalid number of button people targets');
      return { propertyId, propertyType, people: { mode, userIds, ...(includeActor && { includeActor }) } };
    }
    const requestedMode = edit.mode;
    if (requestedMode !== undefined && ((propertyType !== 'multi_select' && propertyType !== 'relation') ||
        (requestedMode !== 'replace' && requestedMode !== 'add' && requestedMode !== 'remove')))
      return fail('Invalid button list edit mode');
    const mode = requestedMode === 'add' || requestedMode === 'remove' ? requestedMode : undefined;
    const rawValue = edit.value;
    if (edit.formula !== undefined) {
      if (propertyType === 'relation') return fail('Choose the related pages for this button');
      if (rawValue !== undefined) return fail('Choose either a manual value or a formula for the button');
      const formula = text(edit.formula, 'button edit formula', 4000).trim();
      const error = validateFormula(formula, true);
      if (!formula || error) return fail(error ?? 'A button edit formula is required');
      if (buttonFormulaOutputError(formula, propertyType))
        return fail('The button formula must return a value compatible with the target property');
      return { propertyId, propertyType, formula, ...(mode && { mode }) };
    }
    if (Array.isArray(rawValue) && rawValue.length > 200) fail('Too many button values');
    if (mode && (!Array.isArray(rawValue) || !rawValue.length)) return fail('Choose a value for the button list edit');
    if (propertyType === 'relation') return {
      propertyId, propertyType, value: rawValue === null ? null : unique(array(rawValue, 'button related pages').map(id), 'button related pages'),
      ...(mode && { mode }),
    };
    return {
      propertyId, propertyType,
      value: Array.isArray(rawValue) ? rawValue.map(literal) : literal(rawValue),
      ...(mode && { mode }),
    };
  });
  unique(result.map(({ propertyId }) => propertyId), 'button target properties');
  return result;
}

function buttonMessage(raw: unknown, purpose: 'notification' | 'confirmation' = 'notification'): DbButtonMessage {
  const label = `${purpose} message`;
  const limit = purpose === 'confirmation' ? MAX_BUTTON_CONFIRMATION_LENGTH : MAX_BUTTON_MESSAGE_LENGTH;
  if (typeof raw === 'string') {
    const message = text(raw, label, limit).trim();
    if (!message) fail(`A button ${purpose} needs a message`);
    return message;
  }
  const parts = array(raw, label);
  if (!parts.length || parts.length > MAX_BUTTON_MESSAGE_PARTS) fail(`Invalid ${label} length`);
  let characters = 0;
  const message = parts.map((raw): DbButtonMessagePart => {
    const part = object(raw, `${label} part`);
    switch (part.type) {
      case 'text': {
        const value = text(part.text, label, limit);
        characters += value.length;
        return { type: 'text', text: value };
      }
      case 'property':
        return { type: 'property', propertyId: id(part.propertyId) };
      case 'user':
        return { type: 'user', userId: id(part.userId) };
      case 'variable':
        return { type: 'variable', variableId: id(part.variableId) };
      case 'context': {
        const value = BUTTON_MESSAGE_CONTEXT.find((value) => value === part.value);
        if (!value) return fail(`Invalid ${purpose} mention`);
        return { type: 'context', value };
      }
      case 'formula': {
        const source = text(part.source, `${purpose} formula`, 4000).trim();
        const error = validateFormula(source, true);
        if (!source || error) return fail(error ?? `A ${purpose} formula is required`);
        return { type: 'formula', source };
      }
      default:
        return fail(`Invalid ${label} part`);
    }
  });
  if (characters > limit || !message.some((part) => part.type !== 'text' || part.text.trim()))
    fail(`Invalid ${label} length`);
  return message;
}

function buttonPageEdits(raw: unknown): DbButtonEditPages[] {
  const actions = array(raw, 'button page edits');
  if (actions.length > MAX_BUTTON_PAGE_EDIT_ACTIONS) return fail('Too many database edit actions');
  return actions.map((raw) => {
    const action = object(raw, 'button page edit');
    const databaseId = action.databaseId === null ? null : id(action.databaseId);
    const edits = buttonEdits(action.edits);
    if (!edits?.length) return fail('Choose a property to edit on matching pages');
    const where = object(action.selection, 'button edit selection');
    if (where.kind === 'all') return { databaseId, edits, selection: { kind: 'all' } };
    if (where.kind !== 'filtered' || (where.mode !== 'and' && where.mode !== 'or'))
      return fail('Choose how to select the pages to edit');
    const filters = databaseFilterReader(undefined, undefined, true).readFilters(where.filters, 1);
    const conditions = filterConditions(filters);
    if (!conditions.length || conditions.some((filter) => !isCompleteDatabaseFilter(filter)))
      return fail('Complete the button filters before saving');
    const seen = new Set(conditions.map(({ propertyId }) => propertyId));
    const types = object(where.propertyTypes, 'button filter property types');
    const propertyTypes = Object.fromEntries([...seen].map((propertyId) => {
      const type = types[propertyId] as DbPropertyType;
      if (!TYPES.includes(type)) return fail('A button filter needs its property type');
      return [propertyId, type];
    }));
    return { databaseId, edits, selection: { kind: 'filtered', mode: where.mode, filters, propertyTypes } };
  });
}

export function validateButtonPageSelection(
  selection: Extract<DbButtonEditPages['selection'], { kind: 'filtered' }>,
  properties: readonly DbProperty[],
) {
  const filters = databaseFilterReader(properties, undefined, true).readFilters(selection.filters, 1);
  const byId = new Map(properties.map((property) => [property.id, property]));
  for (const filter of filterConditions(filters)) {
    const property = byId.get(filter.propertyId);
    if (!property || property.type !== selection.propertyTypes[filter.propertyId])
      return fail('A button filter property was removed or changed type');
    if (['select', 'multi_select', 'status'].includes(property.type) && filter.value !== undefined &&
        !property.options?.some(({ id }) => id === filter.value))
      return fail('A button filter option is unavailable');
  }
  return filters;
}

function buttonVariables(raw: unknown): DbButtonVariable[][] {
  const groups = array(raw, 'button variable groups');
  if (groups.length > MAX_BUTTON_VARIABLES) return fail('Too many button variables');
  const result = groups.map((raw) => {
    const group = array(raw, 'button variables');
    if (!group.length || group.length > MAX_BUTTON_VARIABLES) return fail('Invalid button variable group size');
    return group.map((raw): DbButtonVariable => {
      const variable = object(raw, 'button variable');
      const identity = { id: id(variable.id), name: text(variable.name, 'variable name', 100).trim() };
      if (variable.page === undefined)
        return { ...identity, formula: text(variable.formula, 'variable formula', 4000).trim() };
      if (variable.formula !== undefined) return fail('Provide a formula or a page for the variable');
      const page = object(variable.page, 'button page variable');
      if (page.kind === 'row') return { ...identity, page: { kind: 'row' } };
      if (page.kind === 'created') return { ...identity, page: {
        kind: 'created', ...(page.creationId !== undefined && { creationId: id(page.creationId) }),
      } };
      if (page.kind === 'page') return { ...identity, page: { kind: 'page', pageId: id(page.pageId) } };
      return fail('Unknown button page variable target');
    });
  });
  if (result.flat().length > MAX_BUTTON_VARIABLES) fail('Too many button variables');
  return result;
}

function buttonPageCreation(create: Record<string, unknown>): DbButtonCreatePage {
  const edits = buttonEdits(create.edits);
  return {
    databaseId: create.databaseId === null ? null : id(create.databaseId),
    ...(create.templateId !== undefined && { templateId: create.templateId === null ? null : id(create.templateId) }),
    ...(edits && { edits }),
  };
}

function buttonOpenTarget(raw: unknown): DbButtonOpen {
  const open = object(raw, 'button destination');
  switch (open.kind) {
    case 'row':
    case 'created':
      if (open.mode !== 'side' && open.mode !== 'center' && open.mode !== 'page') return fail('Invalid button page mode');
      return open.kind === 'row' ? { kind: 'row', mode: open.mode } : {
        kind: 'created', mode: open.mode, ...(open.creationId !== undefined && { creationId: id(open.creationId) }),
      };
    case 'page': {
      const mode = open.mode;
      if (mode !== undefined && mode !== 'side' && mode !== 'center' && mode !== 'page') return fail('Invalid button page mode');
      return { kind: 'page', pageId: id(open.pageId), ...(mode !== undefined && { mode }) };
    }
    case 'variable':
      if (open.mode !== 'side' && open.mode !== 'center' && open.mode !== 'page') return fail('Invalid button page mode');
      return { kind: 'variable', variableId: id(open.variableId), mode: open.mode };
    case 'url': {
      const url = databaseButtonUrl(text(open.url, 'button URL', 2000));
      if (!url) return fail('A button URL must be an HTTP or HTTPS address');
      return { kind: 'url', url };
    }
    default:
      return fail('Invalid button destination');
  }
}

function buttonConfirmation(value: Record<string, unknown>): DbButtonConfirmation {
  const message = buttonMessage(value.message, 'confirmation');
  const accept = text(value.accept, 'confirmation button', 60).trim();
  const cancel = text(value.cancel, 'cancel button', 60).trim();
  if (!accept || !cancel) fail('Button confirmation requires a message and both labels');
  return { message, accept, cancel };
}

function buttonSettings(raw: unknown): DbButtonSettings {
  const value = object(raw, 'button settings');
  const settings: DbButtonSettings = {};
  if (value.label !== undefined) {
    const label = text(value.label, 'button label', 100).trim();
    if (label) settings.label = label;
  }
  if (value.confirm !== undefined) settings.confirm = buttonConfirmation(object(value.confirm, 'button confirmation'));
  if (value.confirmations !== undefined) {
    const actions = array(value.confirmations, 'button confirmation actions');
    if (actions.length + Number(!!settings.confirm) > MAX_BUTTON_CONFIRMATIONS) fail('Too many button confirmation actions');
    const confirmations = actions.map((raw) => {
      const action = object(raw, 'button confirmation');
      return { id: id(action.id), ...buttonConfirmation(action) };
    });
    unique(confirmations.map(({ id }) => id), 'button confirmation actions');
    if (confirmations.length) settings.confirmations = confirmations;
  }
  if (value.open !== undefined) settings.open = buttonOpenTarget(value.open);
  if (value.openPages !== undefined) {
    const actions = array(value.openPages, 'button opening actions');
    if (actions.length + Number(!!settings.open) > MAX_BUTTON_OPEN_ACTIONS)
      fail('Too many button opening actions');
    const openings = actions.map((raw) => {
      const action = object(raw, 'button opening action');
      return { id: id(action.id), target: buttonOpenTarget(action.target) };
    });
    unique(openings.map(({ id }) => id), 'button opening actions');
    if (openings.length) settings.openPages = openings;
  }
  if (value.pageIcon !== undefined) {
    const icon = text(value.pageIcon, 'button page icon', 100).trim();
    if (/\p{Cc}/u.test(icon)) fail('Invalid button page icon');
    settings.pageIcon = icon;
  }
  const edits = buttonEdits(value.edits);
  if (edits) settings.edits = edits;
  if (value.rowEdits !== undefined) {
    const actions = array(value.rowEdits, 'button row edit actions');
    if (actions.length + Number(!!edits) > MAX_BUTTON_ROW_EDIT_ACTIONS) fail('Too many button row edit actions');
    const rowEdits = actions.map((raw) => {
      const action = object(raw, 'button row edit action');
      const edits = buttonEdits(action.edits);
      if (!edits) return fail('A button row edit action needs at least one property');
      return { id: id(action.id), edits };
    });
    unique(rowEdits.map(({ id }) => id), 'button row edit actions');
    if (rowEdits.length) settings.rowEdits = rowEdits;
  }
  if (value.editPages !== undefined) {
    const editPages = buttonPageEdits(value.editPages);
    if (editPages.length) settings.editPages = editPages;
  }
  if (value.variables !== undefined) {
    const variables = buttonVariables(value.variables);
    if (variables.length) settings.variables = variables;
  }
  if (value.notify !== undefined) {
    const notify = object(value.notify, 'button notification');
    const recipients = object(notify.recipients, 'button recipients');
    const message = buttonMessage(notify.message);
    if (recipients.kind === 'property') {
      settings.notify = { recipients: { kind: 'property', propertyId: id(recipients.propertyId) }, message };
    } else if (recipients.kind === 'people') {
      const userIds = unique(array(recipients.userIds, 'button recipients').map(id), 'button recipients');
      if (recipients.includeActor !== undefined && typeof recipients.includeActor !== 'boolean')
        fail('Invalid button actor recipient');
      const includeActor = recipients.includeActor === true;
      const count = userIds.length + Number(includeActor);
      if (count < 1 || count > MAX_BUTTON_NOTIFICATION_RECIPIENTS) fail('Select between one and twenty button recipients');
      settings.notify = { recipients: { kind: 'people', userIds, ...(includeActor && { includeActor }) }, message };
    } else fail('Invalid button recipient type');
  }
  if (value.create !== undefined) settings.create = buttonPageCreation(object(value.create, 'button page creation'));
  if (value.createPages !== undefined) {
    const actions = array(value.createPages, 'button page creation actions');
    if (actions.length + Number(!!settings.create) > MAX_BUTTON_PAGE_CREATE_ACTIONS)
      fail('Too many button page creation actions');
    const creations = actions.map((raw) => {
      const create = object(raw, 'button page creation');
      return { id: id(create.id), ...buttonPageCreation(create) };
    });
    unique(creations.map(({ id }) => id), 'button page creation actions');
    if (creations.length) settings.createPages = creations;
  }
  if (value.order !== undefined) {
    const steps = databaseButtonSteps(settings);
    const requested = array(value.order, 'button step order').map((step) => {
      if (typeof step !== 'string' || !steps.includes(step as DbButtonStep)) return fail('Unknown button step');
      return step as DbButtonStep;
    });
    // Orders saved before navigation became a step opened the destination last.
    if (settings.open && !requested.includes('open') && requested.length === steps.length - 1) requested.push('open');
    if (requested.length !== steps.length || new Set(requested).size !== steps.length)
      return fail('The button step order must include every step once');
    if (requested.some((step, index) => step !== steps[index])) settings.order = requested;
  }
  if (!databaseButtonOpeningOrderValid(settings)) fail('A URL can only be the first opening action');
  const variableError = databaseButtonVariableError(settings);
  if (variableError) fail(variableError);
  return settings;
}

export function databaseButtonForRun(data: DbData, action: Extract<DbMutation, { type: 'row.runButton' }>) {
  const trigger = data.schema.properties.find(({ id }) => id === action.propertyId);
  const settings = trigger?.type === 'button' ? trigger.button : undefined;
  if (!settings || !databaseButtonSteps(settings).length)
    return fail('This button has no actions');
  if (JSON.stringify(settings) !== JSON.stringify(buttonSettings(action.expected)))
    return fail('This button changed. Open it again before running it.');
  return settings;
}

function property(
  raw: unknown,
  { previous, seedStatus }: { previous?: DbProperty; seedStatus?: boolean } = {},
): DbProperty {
  const value = object(raw, 'property'),
    propertyId = id(value.id),
    type = value.type as DbPropertyType;
  if (!TYPES.includes(type)) fail('Unsupported property type');
  const name = text(value.name, 'property name', MAX_DATABASE_PROPERTY_NAME_LENGTH);
  if (!name.trim()) fail('Property names cannot be empty');
  const result: DbProperty = { id: propertyId, name, type };
  if (value.description !== undefined)
    result.description = text(value.description, 'property description', 2000);
  if (value.icon !== undefined) result.icon = text(value.icon, 'property icon', 64);
  if (type === 'button' && value.button !== undefined)
    result.button = buttonSettings(value.button);
  if (type === 'unique_id' && value.uniqueIdPrefix !== undefined) {
    const prefix = normalizeDatabaseIdPrefix(text(value.uniqueIdPrefix, 'ID prefix', 80));
    if (!isDatabaseIdPrefix(prefix)) fail('Invalid ID prefix');
    if (prefix) result.uniqueIdPrefix = prefix;
  }
  if (OPTION_TYPES.has(type)) {
    const seededStatus = type === 'status' && seedStatus && value.options === undefined;
    const previousOptions = previous?.type === 'status' && type === 'status'
      ? new Map(previous.options?.map((entry) => [entry.id, entry]))
      : undefined;
    result.options = value.options === undefined
      ? seededStatus ? defaultStatusOptions() : []
      : array(value.options, 'options').map((entry) => option(entry, propertyId, type, previousOptions));
    unique(
      result.options.map((entry) => entry.id),
      'option identifiers',
    );
    unique(
      result.options.map((entry) => entry.name),
      'option names',
    );
    if (result.options.length > MAX_DATABASE_PROPERTY_OPTIONS) fail('Too many options');
    if (type === 'status') {
      const previousDefault = previous?.statusDefaultOptionId;
      if (previousDefault && !result.options.some(({ id }) => id === previousDefault))
        fail('The default status option cannot be deleted');
      const defaultId = value.statusDefaultOptionId === undefined && seededStatus
        ? DEFAULT_NEW_STATUS_OPTION_ID : value.statusDefaultOptionId;
      if (defaultId !== undefined && defaultId !== null) {
        const optionId = id(defaultId);
        if (!result.options.some(({ id }) => id === optionId)) fail('Default status option not found');
        result.statusDefaultOptionId = optionId;
      }
    }
  }
  if (type === 'formula') {
    result.formula = text(value.formula ?? '', 'formula', 4000);
    const error = validateFormula(result.formula);
    if (error) fail(error);
  }
  if (type === 'relation') {
    const relation = object(value.relation, 'relation');
    if (relation.limit !== undefined && relation.limit !== 1) fail('Invalid relation limit');
    const databaseId = id(relation.databaseId);
    const inversePropertyId = relation.inversePropertyId === undefined
      ? previous?.relation?.databaseId === databaseId ? previous.relation.inversePropertyId : undefined
      : id(relation.inversePropertyId);
    const inverseArchiveId = inversePropertyId && (relation.inverseArchiveId === undefined
      ? previous?.relation?.databaseId === databaseId && previous.relation.inversePropertyId === inversePropertyId
        ? previous.relation.inverseArchiveId : undefined
      : id(relation.inverseArchiveId));
    const displayPropertyIds = relation.displayPropertyIds === undefined
      ? previous?.relation?.databaseId === databaseId ? previous.relation.displayPropertyIds : undefined
      : unique(array(relation.displayPropertyIds, 'relation display properties').map(id), 'relation display properties');
    const displayPropertyOrder = relation.displayPropertyOrder === undefined
      ? previous?.relation?.databaseId === databaseId ? previous.relation.displayPropertyOrder : undefined
      : unique(array(relation.displayPropertyOrder, 'relation display order').map(id), 'relation display order');
    if ((displayPropertyIds?.length ?? 0) > MAX_DATABASE_PROPERTIES || (displayPropertyOrder?.length ?? 0) > MAX_DATABASE_PROPERTIES)
      fail('Too many relation display properties');
    result.relation = {
      databaseId,
      ...(relation.limit === 1 && { limit: 1 }),
      ...(inversePropertyId && { inversePropertyId }),
      ...(inverseArchiveId && { inverseArchiveId }),
      ...(displayPropertyIds?.length && { displayPropertyIds }),
      ...(displayPropertyOrder?.length && { displayPropertyOrder }),
    };
  }
  if (type === 'rollup') {
    const rollup = object(value.rollup, 'rollup');
    if (!ROLLUP_AGGREGATIONS.includes(rollup.aggregation as DbRollupAggregation))
      fail('Invalid rollup aggregation');
    result.rollup = {
      relationPropertyId: id(rollup.relationPropertyId),
      propertyId: id(rollup.propertyId),
      aggregation: rollup.aggregation as DbRollupAggregation,
    };
  }
  if (type === 'number' && value.numberFormat !== undefined) {
    if (!['number', 'percent', 'currency'].includes(String(value.numberFormat)))
      fail('Invalid number format');
    result.numberFormat = value.numberFormat as DbProperty['numberFormat'];
  }
  if (type === 'person') {
    const mode = value.personNotifications === undefined && previous?.type === 'person'
      ? previous.personNotifications : value.personNotifications;
    if (mode !== undefined && mode !== 'users' && mode !== 'none') fail('Invalid Person notification setting');
    if (mode === 'none') result.personNotifications = 'none';
  }
  return result;
}
function scalar(value: unknown): DbValue {
  if (
    value === null ||
    (typeof value === 'string' && value.length <= 20000) ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  )
    return value as DbValue;
  if (
    Array.isArray(value) &&
    value.length <= 500 &&
    value.every(
      (entry) =>
        entry === null ||
        (typeof entry === 'string' && entry.length <= 20000) ||
        (typeof entry === 'number' && Number.isFinite(entry)) ||
        typeof entry === 'boolean',
    )
  )
    return value as DbValue;
  return fail('Invalid cell value');
}
function strings(value: unknown): string[] {
  return unique(
    array(value, 'cell values').map((entry) => text(entry, 'cell value', 2000)),
    'cell values',
  );
}
function cell(prop: DbProperty, raw: unknown, legacy = false): DbValue | undefined {
  if (DERIVED.has(prop.type)) {
    if (raw !== undefined && raw !== null && raw !== '')
      fail('Computed properties cannot contain stored values');
    return undefined;
  }
  if (raw === undefined || raw === null || raw === '')
    return prop.type === 'checkbox'
      ? false
      : ['multi_select', 'person', 'file', 'relation'].includes(prop.type)
        ? []
        : null;
  if (OPTION_TYPES.has(prop.type)) {
    const resolve = (value: unknown) => {
      const requested = text(value, 'selected option', 200);
      let found = prop.options!.find(
        (entry) => entry.id === requested || (legacy && entry.name === requested),
      );
      if (!found && legacy) {
        found = option(requested, prop.id, prop.type);
        prop.options!.push(found);
      }
      return found?.id ?? fail('Unknown selected option');
    };
    return prop.type === 'multi_select'
      ? unique(array(raw, 'selected options').map(resolve), 'selected options')
      : resolve(raw);
  }
  if (prop.type === 'number')
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : fail('Numbers must be finite');
  if (prop.type === 'checkbox')
    return typeof raw === 'boolean' ? raw : fail('Checkbox values must be boolean');
  if (prop.type === 'person' || prop.type === 'relation') return strings(raw).map(id);
  if (prop.type === 'place') return databasePlace(raw) ?? fail('Invalid place');
  if (prop.type === 'file') {
    const values = typeof raw === 'string' ? [raw] : strings(raw);
    for (const value of values)
      if (!/^\/uploads\/[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(value) && !/^https?:\/\//i.test(value))
        fail('Invalid file URL');
    return values;
  }
  const value = text(raw, 'cell text', prop.type === 'title' ? 1000 : 20000);
  if (prop.type === 'date') {
    const [start, end] = splitDatabaseDate(value);
    if (!validDatabaseDate(start)) fail('Invalid date');
    if (
      value.includes('/') &&
      (!validDatabaseDate(end) || Date.parse(end) < Date.parse(start))
    )
      fail('Invalid date range');
  }
  if (prop.type === 'url' && !/^https?:\/\//i.test(value)) fail('Invalid URL');
  if (prop.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) fail('Invalid email');
  return value;
}
function timestamp(value: unknown, fallback: string): string {
  return value === undefined
    ? fallback
    : typeof value === 'string' && Number.isFinite(Date.parse(value))
      ? value
      : fail('Invalid timestamp');
}
function normalizeStoredCells(raw: unknown, properties: DbProperty[], legacy = false) {
  const cells: DbRow['cells'] = {};
  const byId = new Map(properties.map((prop) => [prop.id, prop]));
  for (const [key, rawCell] of Object.entries(object(raw ?? {}, 'cells'))) {
    const prop = byId.get(key) ?? fail('Unknown property');
    const normalized = cell(prop, rawCell, legacy);
    if (normalized !== undefined) cells[key] = normalized;
  }
  return cells;
}

export function databaseFormResponseCells(data: DbData, view: DbView, raw: unknown, publicRelations?: ReadonlySet<string>): DbRow['cells'] {
  const incoming = object(raw, 'form response');
  const { questions } = databaseFormResponseSchema(view, data.schema.properties, data.title, publicRelations);
  if (!questions.length) fail('This form has no questions');
  const propertyIds = new Set(questions.map(({ propertyId }) => propertyId));
  if (Object.keys(incoming).some((key) => !propertyIds.has(key))) fail('Unknown form question');
  const response: Record<string, unknown> = Object.create(null);
  for (const question of visibleDatabaseFormQuestions(questions, incoming)) {
    const { propertyId } = question;
    const answer = Object.hasOwn(incoming, propertyId) ? incoming[propertyId] : undefined;
    if (question.required && (answer === undefined || answer === null ||
        (typeof answer === 'string' && !answer.trim()) || (Array.isArray(answer) && !answer.length)))
      fail(`Required answer missing: ${question.label}`);
    if (question.type === 'date' && typeof answer === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(answer))
      fail('Invalid form date');
    if (question.type === 'place' && answer !== undefined && answer !== null) {
      const place = databasePlace(answer);
      if (!place || place[2] === null) fail('Select a place with a location');
    }
    if (question.maxChoices !== undefined && Array.isArray(answer) && answer.length > question.maxChoices)
      fail(`Choose up to ${question.maxChoices} options for ${question.label}`);
    if (answer !== undefined)
      response[propertyId] = question.type === 'text' && question.longAnswer === false && typeof answer === 'string'
        ? answer.replace(/\r\n?|\n/g, ' ') : answer;
  }
  return normalizeStoredCells(response, data.schema.properties);
}

function normalizeTemplate(raw: unknown, properties: DbProperty[]): DbTemplate {
  const value = object(raw, 'template');
  const name = text(value.name, 'template name', 200).trim();
  if (!name) fail('Template names cannot be empty');
  return {
    id: id(value.id),
    name,
    cells: normalizeStoredCells(value.cells, properties),
    content: text(value.content, 'template content', 4 * 1024 * 1024),
  };
}

function parseTemplateContent(content: string) {
  if (!content.trim()) return { blocks: [], flattened: new Map<string, { block: Block }>() };
  let blocks: unknown;
  try {
    blocks = JSON.parse(content);
  } catch {
    return fail('Invalid template content');
  }
  if (!Array.isArray(blocks)) fail('Invalid template content');
  let flattened: ReturnType<typeof flattenDocumentBlocks>;
  try {
    flattened = flattenDocumentBlocks(blocks as Block[]);
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Invalid template content');
  }
  for (const { block } of flattened.values()) {
    if (block.type === 'linkedDatabase')
      fail('A database template cannot contain a linked database block');
    const { props } = block;
    for (const key of ['textColor', 'backgroundColor', 'textAlignment', 'latex', 'language'] as const)
      if (props[key] !== undefined && typeof props[key] !== 'string')
        fail('Invalid template block properties');
    if (props.checked !== undefined && typeof props.checked !== 'boolean')
      fail('Invalid template block properties');
    if (props.level !== undefined && ![1, 2, 3].includes(props.level))
      fail('Invalid template block properties');
    if (props.url !== undefined && props.url !== '' && !isSafeDocumentLink(props.url))
      fail('Invalid template link');
    for (const item of block.content) {
      if (item.type !== 'text') continue;
      const { link } = item.styles;
      if (link !== undefined && link !== '' && !isSafeDocumentLink(link))
        fail('Invalid template link');
    }
  }
  return { blocks: blocks as Block[], flattened };
}

export function validateTemplateContent(content: string): void {
  parseTemplateContent(content);
}

export function materializeTemplateContent(content: string): string {
  if (!content.trim()) return '';
  const { blocks, flattened } = parseTemplateContent(content);
  const ids = new Map(Array.from(flattened.keys(), (id) => [id, crypto.randomUUID()]));
  for (const { block } of flattened.values()) {
    block.id = ids.get(block.id)!;
    for (const item of block.content) {
      const link = item.type === 'text' && item.styles.link;
      if (link && link.startsWith('#')) {
        const target = ids.get(link.slice(1));
        if (target && item.type === 'text') item.styles.link = `#${target}`;
      }
    }
  }
  return JSON.stringify(blocks);
}

function normalizeRow(raw: unknown, properties: DbProperty[], legacy: boolean): DbRow {
  const value = object(raw, 'row'),
    result: DbRow = {
      id: id(value.id),
      cells: normalizeStoredCells(value.cells, properties, legacy),
      createdAt: timestamp(value.createdAt, new Date(0).toISOString()),
      updatedAt: '',
    };
  result.updatedAt = timestamp(value.updatedAt, result.createdAt);
  if (value.uniqueNumber !== undefined) {
    if (typeof value.uniqueNumber !== 'number' || !Number.isSafeInteger(value.uniqueNumber) || value.uniqueNumber < 1)
      return fail('Invalid row identification number');
    result.uniqueNumber = value.uniqueNumber;
  }
  if (value.createdBy !== undefined) result.createdBy = id(value.createdBy);
  if (value.updatedBy !== undefined) result.updatedBy = id(value.updatedBy);
  if (value.pageId !== undefined) result.pageId = id(value.pageId);
  if (value.pageFullWidth !== undefined && value.pageFullWidth !== null) {
    if (typeof value.pageFullWidth !== 'boolean') return fail('Invalid row page width');
    result.pageFullWidth = value.pageFullWidth;
  }
  if (value.templateRequestHash !== undefined) {
    const receipt = text(value.templateRequestHash, 'template creation receipt', 64);
    if (!result.pageId || !/^[a-f0-9]{64}$/.test(receipt)) fail('Invalid template creation receipt');
    result.templateRequestHash = receipt;
  }
  if (value.parentRowId !== undefined) result.parentRowId = id(value.parentRowId);
  if (value.dependsOn !== undefined) {
    const predecessors = unique(
      array(value.dependsOn, 'predecessors').map(id),
      'predecessors',
    );
    if (predecessors.length) result.dependsOn = predecessors;
  }
  return result;
}

function dependencySettings(
  raw: unknown,
  properties: DbProperty[],
): DbDependencySettings | undefined {
  if (raw === null) return undefined;
  const value = object(raw, 'dependency settings');
  const { mode, avoidWeekends } = value;
  if ((mode !== 'overlap' && mode !== 'preserve' && mode !== 'none') || typeof avoidWeekends !== 'boolean')
    return fail('Invalid dependency settings');
  const startPropertyId = value.startPropertyId === undefined ? undefined : id(value.startPropertyId);
  const endPropertyId = value.endPropertyId === undefined ? undefined : id(value.endPropertyId);
  for (const propertyId of [startPropertyId, endPropertyId])
    if (propertyId && properties.find((property) => property.id === propertyId)?.type !== 'date')
      fail('Dependencies require editable date properties');
  if (endPropertyId && (!startPropertyId || endPropertyId === startPropertyId))
    fail('Choose different dates for the dependency start and end');
  return {
    mode,
    avoidWeekends,
    ...(startPropertyId && { startPropertyId }),
    ...(endPropertyId && { endPropertyId }),
  };
}

export function dependencySettingsForSchema(
  settings: DbDependencySettings | undefined,
  properties: DbProperty[],
): DbDependencySettings | undefined {
  if (!settings?.startPropertyId) return settings;
  const dates = new Set(properties.filter(({ type }) => type === 'date').map(({ id }) => id));
  if (dates.has(settings.startPropertyId) &&
      (!settings.endPropertyId || dates.has(settings.endPropertyId))) return settings;
  const next = { ...settings };
  if (!dates.has(settings.startPropertyId)) {
    delete next.startPropertyId;
    delete next.endPropertyId;
  } else delete next.endPropertyId;
  return next;
}

function validateRowHierarchy(rows: DbRow[]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const visited = new Set<string>();
  for (const row of rows) {
    const chain = new Set<string>();
    let current: DbRow | undefined = row;
    while (current && !visited.has(current.id)) {
      if (chain.has(current.id)) fail('A row cannot be nested under itself or one of its sub-items');
      chain.add(current.id);
      current = current.parentRowId
        ? (byId.get(current.parentRowId) ?? fail('Parent row not found'))
        : undefined;
    }
    for (const id of chain) visited.add(id);
  }
}

function databaseRowChildren(rows: readonly DbRow[]) {
  const children = new Map<string, DbRow[]>();
  for (const row of rows) {
    if (!row.parentRowId) continue;
    const siblings = children.get(row.parentRowId);
    if (siblings) siblings.push(row);
    else children.set(row.parentRowId, [row]);
  }
  return children;
}

function rowDescendants(
  children: ReadonlyMap<string, DbRow[]>, rootIds: readonly string[], eligible?: (row: DbRow) => boolean,
): DbRow[] {
  const pending = rootIds.flatMap((rootId) => children.get(rootId) ?? []);
  const visited = new Set(rootIds);
  const result: DbRow[] = [];
  for (let index = 0; index < pending.length; index++) {
    const child = pending[index]!;
    if (visited.has(child.id)) continue;
    visited.add(child.id);
    if (eligible && !eligible(child)) continue;
    result.push(child);
    const direct = children.get(child.id);
    if (direct) for (const descendant of direct) pending.push(descendant);
  }
  return result;
}

export function databaseRowDescendantRows(
  rows: readonly DbRow[], rootIds: readonly string[], eligible?: (row: DbRow) => boolean,
): DbRow[] {
  return rowDescendants(databaseRowChildren(rows), rootIds, eligible);
}

export function databaseRowDescendants(rows: readonly DbRow[], id: string): Set<string> {
  return new Set(databaseRowDescendantRows(rows, [id]).map((row) => row.id));
}

function databaseRowCopyId(rootCopyId: string, index: number) {
  if (!index) return rootCopyId;
  const prefix = `${rootCopyId.startsWith('0') ? '1' : '0'}${rootCopyId.slice(0, 109)}`;
  return `${prefix}_sub_${index.toString(36)}`;
}

/** Reuses the same copy identifiers for shared optimistic and server mutations. */
export function databaseRowCopies(data: DbData, root: DbRow, newId: string) {
  const sources = [root];
  if (data.subItemsEnabled) sources.push(...rowDescendants(databaseRowChildren(data.rows), [root.id]));
  return sources.map((row, index) => ({ row, copyId: databaseRowCopyId(newId, index) }));
}

export function databaseBulkRowCopyGroups(data: DbData, raw: unknown) {
  const requests = array(raw, 'selected rows').map((request) => object(request, 'row copy'));
  const originalIds = normalizeBulkDatabaseRowIds(requests.map((request) => request.id));
  const newIds = normalizeBulkDatabaseRowIds(requests.map((request) => request.newId));
  const selected = new Map(originalIds.map((key, index) => [key, newIds[index]!]));
  const originals = new Set(data.rows.map((row) => row.id));
  if (originalIds.some((key) => !originals.has(key))) fail('Row not found');
  if (newIds.some((key) => selected.has(key))) fail('Use different row identifiers for copies');

  const children = databaseRowChildren(data.rows);
  // Stop at a selected ancestor. Its selected descendants are included once
  // in the same subtree and retain their explicitly requested copy IDs.
  const pending = data.rows.filter((row) => !data.subItemsEnabled || !row.parentRowId);
  const groups = new Map<string, ReturnType<typeof databaseRowCopies>>();
  for (let index = 0; index < pending.length; index++) {
    const root = pending[index]!;
    const copyId = selected.get(root.id);
    if (copyId) {
      const sources = data.subItemsEnabled ? [root, ...rowDescendants(children, [root.id])] : [root];
      groups.set(root.id, sources.map((row, position) => ({
        row, copyId: selected.get(row.id) ?? databaseRowCopyId(copyId, position),
      })));
    } else if (data.subItemsEnabled) {
      for (const child of children.get(root.id) ?? []) pending.push(child);
    }
  }
  unique([...groups.values()].flatMap((copies) => copies.map((copy) => copy.copyId)), 'row copy identifiers');
  return groups;
}

function copyDatabaseRow(data: DbData, source: DbRow, copyId: string, copyIds: Map<string, string>,
  stamp: string, actorId?: string): DbRow {
  const parent = data.subItemsEnabled && source.parentRowId
    ? copyIds.get(source.parentRowId) ?? source.parentRowId : undefined;
  const row: DbRow = {
    id: copyId,
    cells: structuredClone(source.cells),
    createdAt: stamp,
    updatedAt: stamp,
    ...(source.pageFullWidth !== undefined && { pageFullWidth: source.pageFullWidth }),
    ...(parent && { parentRowId: parent }),
  };
  if (data.dependencies && source.dependsOn)
    row.dependsOn = source.dependsOn.map((key) => copyIds.get(key) ?? key);
  if (actorId) row.createdBy = row.updatedBy = actorId;
  return row;
}
/** Generic page previews lack authorization-scoped values. */
export function chartSafeDatabaseContent(content: string, publicDatabaseId?: string): string {
  const hideFormViews = !!publicDatabaseId;
  let redacted = hideFormViews ? '' : content;
  try {
    const raw = object(JSON.parse(content), 'database') as unknown as DbData;
    let projected = projectDatabaseConditionalColors(projectDatabaseTemplates(raw));
    if (projected.schema.properties.some(({ relation }) => relation?.displayPropertyOrder !== undefined)) {
      projected = { ...projected, schema: { properties: projected.schema.properties.map((property) => {
        if (property.relation?.displayPropertyOrder === undefined) return property;
        const { displayPropertyOrder: _order, ...relation } = property.relation;
        return { ...property, relation };
      }) } };
    }
    if (raw.rowLayoutTabs !== undefined) {
      const enabled = raw.rowLayoutTabs?.enabled === true;
      projected = { ...projected };
      delete projected.rowLayoutTabs;
      if (enabled) projected.rowLayoutTabs = { enabled, tabs: [] };
    }
    if (!hideFormViews && projected !== raw) redacted = JSON.stringify(projected);
    const normalized = normalizeDatabase(projected);
    const data = publicDatabaseId
      ? localDashboardWidgets(withoutDatabaseFormViews(normalized), publicDatabaseId) : normalized;
    if (hideFormViews) redacted = data !== normalized || projected !== raw ? JSON.stringify(data) : content;
    const safe = projectDatabaseGroupSettings(
      projectChartGroupScopes(projectDatabaseStructureLock(data)),
    );
    return safe === data &&
      DATABASE_ROW_LAYOUT_FIELDS.every((field) => JSON.stringify(projected[field]) === JSON.stringify(data[field]))
      ? redacted
      : JSON.stringify(safe);
  } catch {
    return redacted;
  }
}

export function databaseRowPropertyOrder(data: Pick<DbData, 'schema' | 'rowPropertyOrder'>): string[] {
  const remaining = new Set(data.schema.properties.filter(({ type }) => type !== 'title').map(({ id }) => id));
  const configured = data.rowPropertyOrder?.filter((id) => remaining.delete(id)) ?? [];
  return [...configured, ...remaining];
}

function moveRelative<T>(
  items: T[],
  source: number,
  target: number,
  position: DbRowPropertyMovePosition,
): boolean {
  if (source === target || source === target + (position === 'before' ? -1 : 1)) return false;
  const [entry] = items.splice(source, 1);
  const index = target - Number(source < target) + Number(position === 'after');
  items.splice(index, 0, entry!);
  return true;
}

function normalizeRowPropertySections(
  raw: unknown,
  order: string[],
  previous?: DbData,
): DbRowPropertySection[] | undefined {
  const input = raw === undefined ? previous?.rowPropertySections : raw;
  if (input === undefined) return undefined;
  const eligible = new Set(order);
  const assigned = new Set<string>();
  const prior = new Map(previous?.rowPropertySections?.map((section) => [section.id, section.propertyIds]));
  const sections = array(input, 'row property sections').map((raw) => {
    const entry = object(raw, 'row property section');
    const sectionId = id(entry.id);
    const name = rowPropertySectionName(entry.name);
    const requested = unique(array(entry.propertyIds, 'section property identifiers').map(id), 'section property identifiers');
    const propertyIds = requested.filter((propertyId) => {
      if (!eligible.has(propertyId)) {
        if (!previous || prior.get(sectionId)?.includes(propertyId)) return false;
        return fail('Row property sections require non-title properties');
      }
      if (assigned.has(propertyId)) return fail('A row property cannot belong to multiple sections');
      assigned.add(propertyId);
      return true;
    });
    return { id: sectionId, name, propertyIds };
  });
  unique(sections.map(({ id }) => id), 'row property section identifiers');
  if (!sections.length) return undefined;
  sections[sections.length - 1]!.propertyIds.push(...order.filter((propertyId) => !assigned.has(propertyId)));
  return sections;
}

function normalizeRowPropertyModules(
  raw: unknown,
  propertyIds: ReadonlySet<string>,
  previous?: DbData,
): DbRowPropertyModule[] | undefined {
  const input = raw === undefined ? previous?.rowPropertyModules : raw;
  if (input === undefined) return undefined;
  const prior = new Map(previous?.rowPropertyModules?.map(({ propertyId, area }) => [propertyId, area]));
  const requested = array(input, 'row property modules').map((raw): DbRowPropertyModule => {
    const entry = object(raw, 'row property module');
    if (entry.area !== 'main' && entry.area !== 'details') return fail('Invalid row property module area');
    return { propertyId: id(entry.propertyId), area: entry.area };
  });
  unique(requested.map(({ propertyId }) => propertyId), 'row property modules');
  const modules = requested.filter(({ propertyId, area }) => {
    if (propertyIds.has(propertyId)) return true;
    if (!previous || prior.get(propertyId) === area) return false;
    return fail('Standalone row modules require non-title properties');
  });
  return modules.length ? modules : undefined;
}

function normalizeRowPageOptions(raw: unknown, previous?: DbData['rowPageOptions']): DbData['rowPageOptions'] {
  const settings = { ...previous };
  for (const [key, value] of Object.entries(object(raw, 'row page options'))) {
    switch (key) {
      case 'fullWidth':
      case 'hidePropertyIcons':
        if (value === undefined) break;
        if (typeof value !== 'boolean') return fail('Invalid row page option');
        if (value) settings[key] = true;
        else delete settings[key];
        break;
      case 'pageDiscussions':
        if (value === undefined) break;
        if (typeof value !== 'boolean') return fail('Invalid page discussion setting');
        if (value) delete settings.pageDiscussions;
        else settings.pageDiscussions = false;
        break;
      case 'inlineComments':
        if (value === undefined) break;
        if (value !== 'default' && value !== 'minimal') return fail('Invalid inline comments setting');
        if (value === 'minimal') settings.inlineComments = value;
        else delete settings.inlineComments;
        break;
      default:
        return fail('Unknown row page option');
    }
  }
  const { fullWidth, hidePropertyIcons, pageDiscussions, inlineComments } = settings;
  if (fullWidth || hidePropertyIcons || pageDiscussions === false || inlineComments) return {
    ...(fullWidth && { fullWidth }),
    ...(hidePropertyIcons && { hidePropertyIcons }),
    ...(pageDiscussions === false && { pageDiscussions }),
    ...(inlineComments && { inlineComments }),
  };
}

function rowLayoutTabName(raw: unknown): string {
  return text(raw, 'row layout tab name', MAX_DATABASE_ROW_LAYOUT_TAB_NAME_LENGTH).trim() ||
    fail('A row layout tab needs a name');
}

function rowLayoutTab(raw: unknown): DbRowLayoutTab {
  const entry = object(raw, 'row layout tab');
  return {
    id: id(entry.id), name: rowLayoutTabName(entry.name), sourceId: id(entry.sourceId), viewId: id(entry.viewId),
    ...(entry.relationPropertyId !== undefined && { relationPropertyId: id(entry.relationPropertyId) }),
  };
}

function normalizeRowLayoutTabs(raw: unknown): DbRowLayoutTabs | undefined {
  const settings = object(raw, 'row layout tabs');
  if (typeof settings.enabled !== 'boolean') return fail('Invalid row layout tab mode');
  const input = array(settings.tabs, 'row layout tabs');
  if (input.length > MAX_DATABASE_ROW_LAYOUT_TABS) return fail('Too many row layout tabs');
  const tabs = input.map(rowLayoutTab);
  unique(tabs.map(({ id }) => id), 'row layout tab identifiers');
  if (settings.enabled || tabs.length) return { enabled: settings.enabled, tabs };
}

export function validateLinkedDatabaseView(raw: unknown, data: DbData, previous?: DbView): DbView {
  const parsed = view(raw, data.schema.properties, new Set(data.rows.map((row) => row.id)), previous);
  if (parsed.type === 'form') fail('Forms are only available in the original database');
  if (parsed.type === 'dashboard') fail('Dashboards are only available in the original database');
  if (parsed.defaultTemplateId) templateById(data, parsed.defaultTemplateId);
  return parsed;
}

function databaseFilterReader(
  properties?: readonly DbProperty[],
  previous?: DbView | 'stored',
  strict = false,
) {
  const allowed = properties && new Set(properties.map(({ id }) => id));
  const requireProperty = (raw: unknown) => {
    const propertyId = id(raw);
    if (allowed && !allowed.has(propertyId)) fail('Unknown filter property');
    return propertyId;
  };
  const filterIds = new Set<string>();
  const previousView = previous === 'stored' ? undefined : previous;
  const previousFilters = previousView
    ? new Map(filterConditions(previousView.filters).map((filter) => [filter.id, filter]))
    : undefined;
  const previousStatus = previousView
    ? new Map(filterConditions(previousView.filters).filter((filter) => filter.statusTargets)
      .map((filter) => [filter.id, filter]))
    : undefined;
  const readCondition = (entry: Record<string, unknown>, filterId: string, readStored = previous === 'stored'): DbFilter => {
    const operator = entry.operator as DbFilter['operator'];
    if (!DATABASE_FILTER_OPERATORS.includes(operator)) fail('Invalid filter operator');
    if (isTypedDatabaseDateFilter({ ...entry, operator })) {
      const propertyId = requireProperty(entry.propertyId);
      const property = properties?.find(({ id }) => id === propertyId)!;
      if ((properties && (!property || !databaseDateFilterPropertyAllowed(property))) || !isDatabaseDateFilterOperator(operator) ||
          entry.statusTargets !== undefined)
        return fail('Invalid date filter property or operator');
      const { dateEndpoint } = entry;
      if (dateEndpoint !== undefined && dateEndpoint !== 'start' && dateEndpoint !== 'end')
        return fail('Invalid date filter endpoint');
      const condition: DbFilter = { id: filterId, propertyId, operator, ...(dateEndpoint && { dateEndpoint }) };
      if (entry.relativeDate !== undefined) {
        const relativeDate = normalizeDatabaseRelativeDate(entry.relativeDate);
        if (!relativeDate || entry.value !== undefined || entry.dateRange !== undefined || operator === 'is_between' ||
            (operator === 'is_relative') === (relativeDate.kind === 'point'))
          return fail('Invalid relative date filter');
        return { ...condition, relativeDate };
      }
      if (entry.dateRange !== undefined) {
        const dateRange = normalizeDatabaseDateRange(entry.dateRange);
        if (!dateRange || operator !== 'is_between' || entry.value !== undefined)
          return fail('Invalid date filter range');
        return { ...condition, dateRange };
      }
      if (entry.value === undefined) return condition;
      if (operator === 'is_relative' || operator === 'is_between' || !isDatabaseDateFilterOperand(entry.value))
        return fail('Invalid date filter value');
      return { ...condition, value: entry.value };
    }
    if (entry.statusTargets !== undefined) {
      if (operator !== 'equals' && operator !== 'not_equals') fail('Invalid status filter operator');
      if (entry.value !== undefined) fail('Status filter targets cannot use a legacy value');
      const propertyId = id(entry.propertyId);
      const property = properties?.find(({ id }) => id === propertyId);
      const targets = array(entry.statusTargets, 'status filter targets');
      if (!targets.length || targets.length > MAX_DATABASE_STATUS_FILTER_TARGETS)
        fail('Invalid status filter target count');
      const statusTargets = targets.map((raw): DbStatusFilterTarget => {
        const target = object(raw, 'status filter target');
        if (target.type === 'category' && isDatabaseStatusCategory(target.value))
          return { type: 'category', value: target.value };
        if (target.type === 'option') return { type: 'option', value: id(target.value) };
        return fail('Invalid status filter target');
      });
      unique(statusTargets.map(({ type, value }) => `${type}:${value}`), 'status filter targets');
      const previousFilter = previousStatus?.get(filterId);
      if (properties && !readStored && statusTargets.some((target) =>
        !hasDatabaseStatusFilterTarget(property, target) &&
        !(previousFilter?.propertyId === propertyId && previousFilter.statusTargets?.some((existing) =>
          existing.type === target.type && existing.value === target.value,
        )),
      )) fail('Unknown status filter target');
      return { id: filterId, propertyId, operator, statusTargets };
    }
    return {
      id: filterId,
      propertyId: requireProperty(entry.propertyId),
      operator,
      ...(entry.value !== undefined && { value: scalar(entry.value) }),
    };
  };
  const readFilters = (items: unknown, depth: number): DbFilterExpression[] =>
    array(items, 'filters').flatMap<DbFilterExpression>((raw) => {
      const entry = object(raw, 'filter');
      const filterId = id(entry.id);
      if (filterIds.has(filterId)) fail('Duplicate filter identifiers');
      filterIds.add(filterId);
      if (filterIds.size > DATABASE_FILTER_LIMIT) fail('Too many filters in this view');
      if (entry.type === 'group') {
        if (entry.statusTargets !== undefined) fail('Invalid status filter targets');
        if (entry.relativeDate !== undefined || entry.dateRange !== undefined || entry.dateEndpoint !== undefined)
          fail('Date conditions require a single property');
        if (depth >= DATABASE_FILTER_DEPTH) fail('Filter groups are nested too deeply');
        const mode = entry.mode;
        if (mode !== 'and' && mode !== 'or') return fail('Invalid filter group mode');
        const filters = readFilters(entry.filters, depth + 1);
        if (strict && !filters.length) return fail('A button filter group needs a condition');
        return filters.length ? [{ type: 'group', id: filterId, mode, filters }] : [];
      }
      if (isTypedDatabaseDateFilter({ ...entry, operator: entry.operator as DbFilter['operator'] })) {
        const property = properties?.find(({ id }) => id === entry.propertyId);
        const old = previousFilters?.get(filterId);
        const unchanged = old?.propertyId === entry.propertyId && old?.operator === entry.operator &&
          old?.dateEndpoint === entry.dateEndpoint &&
          JSON.stringify(old?.relativeDate) === JSON.stringify(entry.relativeDate) &&
          JSON.stringify(old?.dateRange) === JSON.stringify(entry.dateRange) &&
          JSON.stringify(old?.value) === JSON.stringify(entry.value);
        if ((previous === 'stored' || unchanged) &&
            (!property || !databaseDateFilterPropertyAllowed(property))) return [];
      }
      return [readCondition(entry, filterId)];
    });
  return { readCondition, readFilters };
}

function formChoices(raw: unknown, propertyId: string, type: DbPropertyType, retainOriginalNames = false): DbOption[] {
  if (!isDatabaseFormChoice(type)) fail('Only choice questions have options');
  const choices = array(raw, 'form options');
  if (choices.length > MAX_DATABASE_PROPERTY_OPTIONS) fail('Too many options');
  return choices.map((entry) => {
    const choice = option(entry, propertyId, type);
    if (retainOriginalNames) return choice;
    const name = choice.name.trim();
    if (!name) fail('Option names cannot be empty');
    return { ...choice, name };
  });
}

function editedFormProperty(current: DbProperty, edit: Record<string, unknown>, snapshot?: DbFormPropertySnapshot): DbProperty {
  const conflict = () => {
    throw new DatabaseFormPropertyConflictError('A connected property changed. Reload the form before saving.');
  };
  const typeAfter = DATABASE_FORM_QUESTION_TYPES.find((type) => type === edit.typeAfter);
  if (edit.typeAfter !== undefined && (!typeAfter || current.type === 'title')) fail('Unsupported question type change');
  if (!supportsDatabaseFormQuestion(current.type) || (current.type !== edit.type && current.type !== typeAfter)) return conflict();
  const type = typeAfter ?? current.type;
  let name = current.name;
  let options = isDatabaseFormChoice(type) ? snapshot?.options ?? current.options ?? [] : undefined;
  if (edit.name !== undefined) {
    const change = object(edit.name, 'form property name change');
    name = text(change.after, 'property name', MAX_DATABASE_PROPERTY_NAME_LENGTH).trim();
    if (current.name !== name && current.name !== change.before) return conflict();
  }
  if (edit.options !== undefined) {
    const change = object(edit.options, 'form option change');
    options = formChoices(change.after, current.id, type);
    const serialized = JSON.stringify(current.options);
    if (isDatabaseFormChoice(current.type) && serialized !== JSON.stringify(options) &&
        serialized !== JSON.stringify(formChoices(change.before, current.id, current.type, true))) return conflict();
    const retained = new Set(options.map(({ id }) => id));
    if (type === current.type && current.options?.some(({ id }) => !retained.has(id)))
      fail('Existing options can be removed from the database property settings');
  }
  return property({ ...current, name, type, options });
}

function formSubmitScreen(raw: unknown): DbFormSubmitScreen | undefined {
  if (raw === undefined) return;
  const input = object(raw, 'form submit screen');
  const buttonText = input.buttonText === undefined ? undefined : text(input.buttonText, 'submit button text', 200).trim();
  const confirmationTitle = input.confirmationTitle === undefined ? undefined : text(input.confirmationTitle, 'confirmation title', 200).trim();
  const confirmationBody = input.confirmationBody === undefined ? undefined : text(input.confirmationBody, 'confirmation body', 4000).trim();
  const buttonColor = COLORS.find((color) => color === input.buttonColor);
  if (input.buttonColor !== undefined && !buttonColor) return fail('Invalid submit button color');
  const customColor = buttonColor && buttonColor !== 'default' ? buttonColor : undefined;
  if (buttonText || confirmationTitle || confirmationBody || customColor) return {
    ...(buttonText && { buttonText }), ...(customColor && { buttonColor: customColor }),
    ...(confirmationTitle && { confirmationTitle }), ...(confirmationBody && { confirmationBody }),
  };
}

function formView(raw: unknown, properties: DbProperty[], previous?: DbView | 'stored'): DbFormView {
  const supported = new Map(properties.filter(({ type }) => supportsDatabaseFormQuestion(type)).map(({ id, type }) => [id, type]));
  const configured = raw === undefined && previous !== 'stored' ? previous?.form : raw;
  if (configured === undefined) return { questions: [...supported].map(([propertyId, type]) =>
    previous ? { propertyId } : newDatabaseFormQuestion(propertyId, type)) };
  const input = object(configured, 'form settings');
  const questions = array(input.questions, 'form questions');
  const oldQuestions = new Map(previous && previous !== 'stored' ? previous.form?.questions.map((question) => [question.propertyId, question]) : []);
  const seen = new Set<string>();
  const normalized = questions.flatMap<DbFormView['questions'][number]>((entry) => {
    const question = object(entry, 'form question');
    const propertyId = id(question.propertyId);
    if (seen.has(propertyId)) fail('Duplicate form question');
    seen.add(propertyId);
    const propertyType = supported.get(propertyId);
    if (!propertyType) {
      if (previous === 'stored' || oldQuestions.has(propertyId)) return [];
      return fail('Unsupported form question property');
    }
    const label = question.label === undefined ? undefined : text(question.label, 'form question label', 500).trim();
    const description = question.description === undefined ? undefined : text(question.description, 'form question description', 4000).trim();
    if (question.required !== undefined && typeof question.required !== 'boolean') fail('Invalid form question requirement');
    if (question.longAnswer !== undefined && typeof question.longAnswer !== 'boolean') fail('Invalid form answer format');
    if (question.syncPropertyName !== undefined && question.syncPropertyName !== false) fail('Invalid question name sync setting');
    const { choiceDisplay, maxChoices } = question;
    if (choiceDisplay !== undefined && choiceDisplay !== 'list' && choiceDisplay !== 'dropdown') return fail('Invalid form choice display');
    if (maxChoices !== undefined && (typeof maxChoices !== 'number' || !Number.isInteger(maxChoices) ||
        maxChoices < 1 || maxChoices > MAX_DATABASE_PROPERTY_OPTIONS)) return fail('Invalid form choice limit');
    // Earlier forms always used multiline text. Apply the short default only to new questions.
    const longAnswer = question.longAnswer ?? oldQuestions.get(propertyId)?.longAnswer ??
      (previous === 'stored' || oldQuestions.has(propertyId) ? undefined : false);
    const condition = question.showWhen === undefined ? undefined : object(question.showWhen, 'form question condition');
    const showWhen = condition && { propertyId: id(condition.propertyId), optionId: id(condition.optionId) };
    return [{ propertyId, ...(label && { label }), ...(description && { description }),
      ...(question.required === true && { required: true }),
      ...(propertyType === 'text' && typeof longAnswer === 'boolean' && { longAnswer }),
      ...(question.syncPropertyName === false && { syncPropertyName: false }),
      ...(isDatabaseFormChoice(propertyType) && choiceDisplay && { choiceDisplay }),
      ...((propertyType === 'multi_select' || propertyType === 'person' || propertyType === 'relation') &&
        maxChoices !== undefined && { maxChoices }),
      ...(showWhen && { showWhen }),
    }];
  });
  const configuredIds = new Set(normalized.map(({ propertyId }) => propertyId));
  const propertiesById = new Map(properties.map((property) => [property.id, property]));
  const ordered = orderDatabaseFormQuestions(normalized.filter(({ propertyId, showWhen }) => {
    if (!showWhen) return true;
    const parent = propertiesById.get(showWhen.propertyId);
    const valid = parent && parent.id !== propertyId && configuredIds.has(parent.id) &&
      isDatabaseFormChoice(parent.type) && parent.options?.some(({ id }) => id === showWhen.optionId);
    if (!valid && previous !== 'stored') return fail('Invalid form question condition');
    return !!valid;
  }), (propertyId) => propertiesById.get(propertyId)?.options);
  // Deleting a source question or choice outside the builder unlinks its dependent questions.
  if (previous !== 'stored' && ordered.length !== normalized.length) return fail('Circular form question conditions');
  const title = input.title === undefined ? undefined : text(input.title, 'form title', 200).trim();
  const description = input.description === undefined ? undefined : text(input.description, 'form description', 4000).trim();
  const icon = input.icon === undefined ? undefined : text(input.icon, 'form icon', 2048).trim();
  const cover = input.cover === undefined ? undefined : text(input.cover, 'form cover', 2048).trim();
  const iconValid = !!icon && validFormIcon(icon);
  const coverValid = !!cover && validFormCover(cover);
  if (previous !== 'stored' && ((icon && !iconValid) || (cover && !coverValid))) fail('Invalid form appearance');
  const submitScreen = formSubmitScreen(input.submitScreen);
  if (input.workspaceResponses !== undefined && typeof input.workspaceResponses !== 'boolean') fail('Invalid form audience');
  return { questions: ordered, ...(title && { title }), ...(description && { description }),
    ...(iconValid && { icon }), ...(coverValid && { cover }),
    ...(submitScreen && { submitScreen }),
    ...(input.workspaceResponses === true && { workspaceResponses: true }) };
}

function dashboardRows(value: unknown): DbDashboardRow[] {
  if (value === undefined) return [];
  const input = array(value, 'dashboard rows');
  if (input.length > DASHBOARD_WIDGET_LIMIT) fail('Too many dashboard rows');
  const dimension = (raw: unknown, minimum: number, maximum: number, label: string) => {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < minimum || raw > maximum)
      return fail(`Invalid dashboard ${label}`);
    return raw;
  };
  const rows = input.map((raw) => {
    const row = object(raw, 'dashboard row');
    const widgets = array(row.widgets, 'dashboard widgets');
    if (!widgets.length || widgets.length > DASHBOARD_ROW_WIDGET_LIMIT) fail('Invalid dashboard row widget count');
    return {
      id: id(row.id), height: dimension(row.height, DASHBOARD_MIN_ROW_HEIGHT, DASHBOARD_MAX_ROW_HEIGHT, 'row height'),
      widgets: widgets.map((rawWidget) => {
        const widget = object(rawWidget, 'dashboard widget');
        return {
          id: id(widget.id), viewId: id(widget.viewId), width: dimension(widget.width, 1, DASHBOARD_MAX_WIDGET_WEIGHT, 'widget width'),
          ...(widget.sourceId !== undefined && { sourceId: id(widget.sourceId) }),
        };
      }),
    };
  });
  unique(rows.map(({ id }) => id), 'dashboard rows');
  const widgets = rows.flatMap((row) => row.widgets);
  if (widgets.length > DASHBOARD_WIDGET_LIMIT) fail('Too many dashboard widgets');
  unique(widgets.map(({ id }) => id), 'dashboard widgets');
  return rows;
}

function dashboardFilters(value: unknown): DbDashboardFilter[] {
  if (value === undefined) return [];
  const input = array(value, 'dashboard filters');
  if (input.length > DATABASE_FILTER_LIMIT) fail('Too many dashboard filters');
  const filters = input.map((raw): DbDashboardFilter => {
    const entry = object(raw, 'dashboard filter');
    const { scope } = entry;
    if (scope !== 'source' && scope !== 'shared') return fail('Invalid dashboard filter scope');
    if (scope === 'shared' && entry.sourceId !== undefined) return fail('A shared dashboard filter cannot target a source');
    const type = entry.propertyType as DbPropertyType;
    if (!TYPES.includes(type) || type === 'button') return fail('Invalid dashboard filter property type');
    const name = text(entry.propertyName, 'dashboard filter property name', MAX_DATABASE_PROPERTY_NAME_LENGTH).trim();
    if (!name) return fail('A dashboard filter needs a property name');
    const condition = object(entry.condition, 'dashboard filter condition');
    const propertyId = scope === 'shared' ? 'shared' : id(condition.propertyId);
    const targets = condition.statusTargets === undefined ? undefined : array(condition.statusTargets, 'dashboard filter status targets');
    if (targets && type !== 'status') return fail('Status targets require a status property');
    // Shared status operands name choices that have different IDs in each database.
    const labels = new Map<string, string>();
    const statusTargets = scope === 'shared' ? targets?.map((value, index) => {
      const target = object(value, 'dashboard status target');
      if (target.type !== 'option') return target;
      const label = text(target.value, 'dashboard status option', 2000).trim();
      if (!label) return fail('A dashboard status option needs a name');
      const key = String(index);
      labels.set(key, label);
      return { type: 'option', value: key };
    }) : targets;
    const parsed = databaseFilterReader([{ id: propertyId, name, type }], 'stored')
      .readCondition({ ...condition, propertyId, statusTargets }, id(condition.id));
    if (parsed.statusTargets) {
      parsed.statusTargets = parsed.statusTargets.map((target) => target.type === 'option'
        ? { ...target, value: labels.get(target.value) ?? target.value } : target);
      unique(parsed.statusTargets.map(({ type, value }) => `${type}:${value}`), 'dashboard status targets');
    }
    if (!isCompleteDatabaseFilter(parsed)) return fail('Incomplete dashboard filter');
    if (typeof parsed.value === 'string' && parsed.value.length > 2000) return fail('Dashboard filter value is too long');
    return { scope, propertyName: name, propertyType: type, condition: parsed,
      ...(entry.sourceId !== undefined && { sourceId: id(entry.sourceId) }) };
  });
  unique(filters.map(({ condition }) => condition.id), 'dashboard filter identifiers');
  return filters;
}

function view(
  raw: unknown,
  properties: DbProperty[],
  rowIds: Set<string>,
  previous?: DbView | 'stored',
  changedConditionalProperties?: ReadonlySet<string>,
): DbView {
  const value = object(raw, 'view'),
    propertyIds = properties.map((prop) => prop.id),
    allowed = new Set(propertyIds);
  const requireProperty = (raw: unknown) => {
    const value = id(raw);
    if (!allowed.has(value)) fail('Unknown view property');
    return value;
  };
  const type = value.type ?? 'table';
  if (!DATABASE_VIEW_TYPES.includes(type as DbView['type']))
    fail('Unsupported view type');
  const previousView = previous === 'stored' ? undefined : previous;
  const { readCondition, readFilters } = databaseFilterReader(properties, previous);
  const filters = readFilters(value.filters === undefined ? [] : value.filters, 1);
  const requestedSorts = (value.sorts === undefined ? [] : array(value.sorts, 'sorts')).map((raw) => {
    const entry = object(raw, 'sort');
    if (!['asc', 'desc'].includes(String(entry.direction))) fail('Invalid sort direction');
    return {
      propertyId: requireProperty(entry.propertyId),
      direction: entry.direction as 'asc' | 'desc',
    };
  });
  unique(requestedSorts.map(({ propertyId }) => propertyId), 'sort properties');
  const sorts = pruneDatabaseSorts(requestedSorts, properties);
  if (previous !== 'stored' && sorts.length !== requestedSorts.length) {
    const allowedSorts = new Set(sorts.map(({ propertyId }) => propertyId));
    if (requestedSorts.some(({ propertyId, direction }) => !allowedSorts.has(propertyId) &&
        !previousView?.sorts.some((sort) => sort.propertyId === propertyId && sort.direction === direction)))
      fail('This property cannot be sorted');
  }
  const hiddenProperties = value.hiddenProperties === undefined
    ? (type === 'calendar' ? defaultCalendarHiddenProperties(properties) : [])
    : unique(array(value.hiddenProperties, 'hidden properties').map(requireProperty), 'hidden properties');
  const order = unique(
    (value.propertyOrder === undefined
      ? propertyIds
      : array(value.propertyOrder, 'property order')
    ).map(requireProperty),
    'property order',
  );
  const widths: Record<string, number> = {};
  for (const [key, width] of Object.entries(object(value.widths ?? {}, 'column widths'))) {
    requireProperty(key);
    if (typeof width !== 'number' || !Number.isFinite(width) || width < 60 || width > 1600)
      fail('Invalid column width');
    widths[key] = width as number;
  }
  const result: DbView = {
    id: id(value.id),
    name: text(value.name, 'view name', 100),
    type: type as DbView['type'],
    filters,
    filterMode: value.filterMode === undefined ? 'and' : (value.filterMode as 'and' | 'or'),
    sorts,
    hiddenProperties,
    propertyOrder: [...order, ...propertyIds.filter((key) => !order.includes(key))],
    widths,
  };
  if (result.type === 'form') result.form = formView(value.form, properties, previous);
  if (result.type === 'dashboard') {
    result.dashboard = dashboardRows(value.dashboard);
    const dashboardConditions = dashboardFilters(value.dashboardFilters);
    if (dashboardConditions.length) result.dashboardFilters = dashboardConditions;
  }
  const rawColors = value.conditionalColors === undefined ? previousView?.conditionalColors : value.conditionalColors;
  if (rawColors !== undefined) {
    const rules = array(rawColors, 'conditional colors');
    if (rules.length > DATABASE_FILTER_LIMIT) fail('Too many conditional colors in this view');
    const prior = new Map(previousView?.conditionalColors?.map((rule) => [rule.condition.id, rule]));
    const ids = new Set<string>();
    const colors = rules.flatMap<DbConditionalColorRule>((raw) => {
      const entry = object(raw, 'conditional color');
      const input = object(entry.condition, 'conditional color condition');
      const ruleId = id(input.id);
      if (ids.has(ruleId)) fail('Duplicate conditional color identifiers');
      ids.add(ruleId);
      if (input.type === 'group') return fail('Conditional colors require one property condition');
      const color = entry.color as DbConditionalColorRule['color'];
      if (color !== 'property' && !DATABASE_CONDITIONAL_COLORS.includes(color)) return fail('Invalid conditional color');
      const applyTo = entry.applyTo;
      if (applyTo !== 'row' && applyTo !== 'property') return fail('Invalid conditional color target');
      const propertyId = id(input.propertyId);
      const previousRule = prior.get(ruleId);
      const unchanged = previousRule?.condition.propertyId === propertyId &&
        previousRule.condition.operator === input.operator && previousRule.color === color &&
        previousRule.applyTo === applyTo && JSON.stringify(previousRule.condition.value) === JSON.stringify(input.value) &&
        JSON.stringify(previousRule.condition.statusTargets) === JSON.stringify(input.statusTargets) &&
        JSON.stringify(previousRule.condition.relativeDate) === JSON.stringify(input.relativeDate) &&
        JSON.stringify(previousRule.condition.dateRange) === JSON.stringify(input.dateRange) &&
        previousRule.condition.dateEndpoint === input.dateEndpoint;
      const stale = previous === 'stored' || unchanged;
      if (!allowed.has(propertyId) || (unchanged && changedConditionalProperties?.has(propertyId)))
        return stale ? [] : fail('Unknown conditional color property');
      const property = properties.find(({ id }) => id === propertyId)!;
      if (isTypedDatabaseDateFilter({ ...input, operator: input.operator as DbFilter['operator'] }) &&
          !databaseDateFilterPropertyAllowed(property)) return stale ? [] : fail('Invalid date filter property');
      const incompleteStatus = property.type === 'status' && input.value === undefined &&
        Array.isArray(input.statusTargets) && input.statusTargets.length === 0;
      const condition = readCondition(incompleteStatus ? { ...input, statusTargets: undefined } : input, ruleId, true);
      if (!filterUsesValue(condition.operator)) delete condition.value;
      const target = unchanged && previousView?.type !== result.type && result.type !== 'table'
        ? 'row' : applyTo;
      const rule: DbConditionalColorRule = { condition, applyTo: target, color };
      if (!databaseConditionalColorRuleAllowed(result.type, property, rule))
        return stale ? [] : fail('Unsupported conditional color for this view or property');
      return [rule];
    });
    if (colors.length) result.conditionalColors = colors;
  }
  if (
    !result.name.trim() ||
    !['and', 'or'].includes(result.filterMode) ||
    sorts.length > DATABASE_SORT_LIMIT
  )
    fail('Invalid view');
  if (value.statusDisplay !== undefined) {
    const statusDisplay: NonNullable<DbView['statusDisplay']> = {};
    for (const [rawId, display] of Object.entries(object(value.statusDisplay, 'status display'))) {
      const propertyId = id(rawId);
      if (display !== 'checkbox') fail('Invalid status display mode');
      if (!properties.some((property) => property.id === propertyId && property.type === 'status')) {
        if (previous === 'stored' || previousView?.statusDisplay?.[propertyId] === 'checkbox') continue;
        fail('Status display requires a status property');
      }
      statusDisplay[propertyId] = 'checkbox';
    }
    if (Object.keys(statusDisplay).length) result.statusDisplay = statusDisplay;
  }
  if (value.groupBy !== undefined && value.groupBy !== '')
    result.groupBy = requireProperty(value.groupBy);
  const schema = { schema: { properties } };
  if (result.type === 'board' && value.subGroupBy !== undefined && value.subGroupBy !== '') {
    result.subGroupBy = requireProperty(value.subGroupBy);
    if (!getGroupProperty(schema, result, 'subgroup')) delete result.subGroupBy;
  }
  if (supportsDatabaseGrouping(result.type)) {
    const readSettings = (raw: unknown, property: DbProperty | undefined) => {
      if (raw == null || !property) return undefined;
      const entry = object(raw, 'group settings');
      if (id(entry.propertyId) !== property.id) return undefined;
      const multiMode = databaseGroupMultiMode(result.type, property);
      const settings: DbGroupSettings = { propertyId: property.id };
      const modes = databaseGroupModes(property);
      if (entry.mode !== undefined) {
        const mode = entry.mode as DbGroupMode;
        if (!DATABASE_GROUP_MODES.includes(mode)) fail('Invalid group mode');
        if (!modes.includes(mode)) fail('Unsupported group mode for this property');
        settings.mode = mode;
      }
      if (entry.range !== undefined) {
        const range = entry.range;
        if (!modes.includes('numberRange') || !isDatabaseGroupRange(range))
          return fail('Invalid group range');
        settings.range = { min: range.min, max: range.max, step: range.step };
      }
      if (entry.timeZone !== undefined) {
        if (!modes.includes('relative') || !isDatabaseGroupTimeZone(entry.timeZone))
          return fail('Invalid group time zone');
        settings.timeZone = entry.timeZone;
      }
      if (entry.sort !== undefined) {
        if (entry.sort !== 'manual' && entry.sort !== 'asc' && entry.sort !== 'desc')
          fail('Invalid group sort');
        settings.sort = entry.sort as DbGroupSettings['sort'];
      }
      if (entry.hideEmpty !== undefined) {
        if (typeof entry.hideEmpty !== 'boolean') fail('Invalid empty group visibility');
        settings.hideEmpty = entry.hideEmpty as boolean;
      }
      if (settings.mode === 'week' && entry.weekStartsOn !== undefined &&
          DATABASE_DATE_TYPES.some((type) => type === property.type)) {
        if (entry.weekStartsOn !== 1) fail('Invalid group week start');
        settings.weekStartsOn = 1;
      }
      for (const field of ['order', 'hidden'] as const) {
        if (entry[field] === undefined) continue;
        const keys = array(entry[field], 'group keys');
        if (keys.length > 10000) fail('Too many group keys');
        const parsed = unique(keys.map((raw) => text(raw, 'group key', 4 * 1024 * 1024)), 'group keys');
        settings[field] = migrateDatabaseGroupKeys(property, parsed, field);
      }
      const legacyWeekStart = legacyDatabaseGroupWeekStart(property, settings);
      if (legacyWeekStart !== undefined) settings.weekStartsOn = legacyWeekStart;
      for (const field of ['order', 'hidden'] as const) {
        const keys = settings[field];
        if (!keys) continue;
        settings[field] = keys.filter((key) => {
          const status = databaseGroupKeyStatus(property, key, multiMode, settings);
          if (status === 'invalid') return fail('Invalid group key');
          return status === 'valid';
        });
      }
      return settings;
    };
    const primary = readSettings(value.groupSettings, getGroupProperty(schema, result));
    const secondary = readSettings(value.subGroupSettings, getGroupProperty(schema, result, 'subgroup'));
    if (primary) result.groupSettings = primary;
    if (secondary) result.subGroupSettings = secondary;
  }
  if (value.showPageIcons !== undefined) {
    if (typeof value.showPageIcons !== 'boolean') fail('Invalid page icon setting');
    result.showPageIcons = value.showPageIcons as boolean;
  }
  if (result.type === 'feed') {
    for (const field of ['feedShowAuthor', 'feedWrapProperties'] as const) {
      if (value[field] === undefined) continue;
      if (typeof value[field] !== 'boolean') fail('Invalid feed display setting');
      result[field] = value[field] as boolean;
    }
    if (value.feedLoadLimit !== undefined) {
      const limit = FEED_LOAD_LIMITS.find((entry) => entry === value.feedLoadLimit);
      if (limit === undefined) fail('Invalid feed load limit');
      result.feedLoadLimit = limit;
    }
  }
  if (value.rowOpenMode != null) {
    if (
      value.rowOpenMode !== 'side' &&
      value.rowOpenMode !== 'center' &&
      value.rowOpenMode !== 'page'
    )
      fail('Invalid row opening mode');
    result.rowOpenMode = value.rowOpenMode as DbRowOpenMode;
  }
  if (value.wrappedProperties !== undefined)
    result.wrappedProperties = unique(
      array(value.wrappedProperties, 'wrapped properties').map(requireProperty),
      'wrapped properties',
    );
  if (value.frozenThrough !== undefined && value.frozenThrough !== '')
    result.frozenThrough = requireProperty(value.frozenThrough);
  for (const key of ['dateProperty', 'timelineEndProperty'] as const) {
    if (value[key] === undefined || value[key] === '') continue;
    const propertyId = requireProperty(value[key]);
    const property = properties.find((entry) => entry.id === propertyId)!;
    if (!DATABASE_DATE_TYPES.some((type) => type === property.type)) {
      const calendarSource = result.type === 'calendar' && key === 'dateProperty';
      const existingCalendarSource = key === 'dateProperty' && previousView?.type === 'calendar' &&
        previousView.dateProperty === propertyId;
      if (!(calendarSource && (property.type === 'formula' || property.type === 'rollup') &&
        databaseCalendarDateProperties(properties).some(({ id }) => id === propertyId))) {
        if ((calendarSource && previous === 'stored') || existingCalendarSource) continue;
        fail('Calendar and timeline require a date property');
      }
    }
    result[key] = propertyId;
  }
  if (result.type === 'calendar' && value.calendarShowWeekends !== undefined) {
    if (typeof value.calendarShowWeekends !== 'boolean') fail('Invalid calendar weekend visibility');
    result.calendarShowWeekends = value.calendarShowWeekends as boolean;
  }
  if (result.type === 'calendar' && value.calendarDisplayUnit !== undefined) {
    if (value.calendarDisplayUnit !== 'month' && value.calendarDisplayUnit !== 'week') fail('Invalid calendar display unit');
    result.calendarDisplayUnit = value.calendarDisplayUnit as DbView['calendarDisplayUnit'];
  }
  if (result.type === 'map' && value.mapBy !== undefined && value.mapBy !== '') {
    const propertyId = id(value.mapBy);
    if (properties.some(({ id, type }) => id === propertyId && type === 'place')) result.mapBy = propertyId;
    else if (previous !== 'stored' && previousView?.mapBy !== propertyId) fail('Map views require a place property');
  }
  if (value.timelineScale !== undefined) {
    const scale = TIMELINE_SCALES.find((entry) => entry === value.timelineScale);
    if (!scale) fail('Invalid timeline scale');
    result.timelineScale = scale;
  }
  if (value.timelineTableVisible !== undefined) {
    if (typeof value.timelineTableVisible !== 'boolean') fail('Invalid timeline table visibility');
    result.timelineTableVisible = value.timelineTableVisible as boolean;
  }
  if (value.timelineLoadLimit !== undefined) {
    if (!TIMELINE_LOAD_LIMITS.some((limit) => limit === value.timelineLoadLimit))
      fail('Invalid timeline load limit');
    result.timelineLoadLimit = value.timelineLoadLimit as number;
  }
  if (value.timelineColumns !== undefined) {
    const columns = array(value.timelineColumns, 'timeline columns');
    if (columns.length > properties.length) fail('Too many timeline columns');
    result.timelineColumns = columns.map((column) => {
      const entry = object(column, 'timeline column');
      if (typeof entry.visible !== 'boolean') fail('Invalid timeline column visibility');
      const width = entry.width;
      if (width !== undefined &&
          (typeof width !== 'number' || !Number.isFinite(width) || width < 60 || width > 1600))
        fail('Invalid timeline column width');
      if (entry.aggregation !== undefined && !VIEW_AGGREGATIONS.includes(entry.aggregation as DbViewAggregation))
        fail('Invalid aggregation');
      return {
        propertyId: requireProperty(entry.propertyId),
        visible: entry.visible as boolean,
        ...(width !== undefined && { width: width as number }),
        ...(entry.aggregation !== undefined && { aggregation: entry.aggregation as DbViewAggregation }),
      };
    });
    unique(result.timelineColumns.map((column) => column.propertyId), 'timeline columns');
  }
  if (value.rowOrder !== undefined) {
    const order = array(value.rowOrder, 'row order');
    if (order.length > 10000) fail('Too many ordered rows');
    result.rowOrder = unique(order.map(id), 'row order').filter((rowId) => rowIds.has(rowId));
  }
  if (value.chart !== undefined) {
    const rawChart = object(value.chart, 'chart');
    const chart: DbChartConfig = {};
    const options = {
      kind: DATABASE_CHART_TYPES,
      aggregation: DATABASE_CHART_AGGREGATIONS,
      sort: DATABASE_CHART_SORTS,
      dateBucket: DATABASE_CHART_DATE_BUCKETS,
      palette: DATABASE_CHART_PALETTES,
      height: DATABASE_CHART_HEIGHTS,
      donutLabels: DATABASE_CHART_DONUT_LABELS,
      gridDirection: DATABASE_CHART_GRID_DIRECTIONS,
    };
    for (const [key, allowed] of Object.entries(options)) {
      if (rawChart[key] === undefined) continue;
      if (!allowed.some((entry) => entry === rawChart[key])) fail(`Invalid chart ${key}`);
      Object.assign(chart, { [key]: rawChart[key] });
    }
    for (const key of [
      'omitZero', 'cumulative', 'showLabels', 'showGrid', 'showLegend', 'showCategoryName',
      'showValueName', 'smoothLine', 'gradientArea', 'showDonutTotal', 'colorByValue',
    ] as const) {
      if (rawChart[key] === undefined) continue;
      if (typeof rawChart[key] !== 'boolean') fail(`Invalid chart ${key}`);
      chart[key] = rawChart[key] as boolean;
    }
    for (const role of ['category', 'value', 'series'] as const) {
      const key = `${role}Property` as const;
      if (rawChart[key] === undefined || rawChart[key] === '') continue;
      const find = requireProperty(rawChart[key]);
      if (!chartPropertyAllowed(properties.find((entry) => entry.id === find)!, role))
        fail('Unsupported chart property');
      chart[key] = find;
    }
    if (chart.aggregation && !chartAggregations(
      properties.find((entry) => entry.id === chart.valueProperty),
    ).includes(chart.aggregation)) fail('Chart calculation does not match its property');
    if (rawChart.hiddenCategories !== undefined)
      chart.hiddenCategories = chartGroupScope(rawChart.hiddenCategories, properties, 'category');
    if (rawChart.hiddenSeries !== undefined)
      chart.hiddenSeries = chartGroupScope(rawChart.hiddenSeries, properties, 'series');
    result.chart = chart;
  }
  if (value.chartSlices !== undefined) {
    const slices = array(value.chartSlices, 'chart drilldowns');
    if (slices.length > 8) fail('Too many chart drilldowns');
    result.chartSlices = slices.map((entry) => {
      const rawSlice = object(entry, 'chart drilldown');
      const slice: DbChartSlice = {};
      if (rawSlice.empty !== undefined) {
        if (typeof rawSlice.empty !== 'boolean') fail('Invalid empty drilldown');
        slice.empty = rawSlice.empty as boolean;
      }
      if (rawSlice.search !== undefined)
        slice.search = text(rawSlice.search, 'chart drilldown search', 20000);
      for (const role of ['category', 'series'] as const)
        if (rawSlice[role] !== undefined) slice[role] = chartGroupScope(rawSlice[role], properties, role);
      if (rawSlice.measure !== undefined) {
        const measure = object(rawSlice.measure, 'drilldown measure');
        const propertyId = requireProperty(measure.propertyId);
        const property = properties.find((item) => item.id === propertyId)!;
        const aggregation = measure.aggregation as NonNullable<DbChartConfig['aggregation']>;
        if (!chartPropertyAllowed(property, 'value') || !chartAggregations(property).includes(aggregation))
          fail('Invalid drilldown measure');
        slice.measure = { propertyId, aggregation };
      }
      return slice;
    });
  }
  if (value.aggregations !== undefined) {
    result.aggregations = {};
    for (const [key, aggregation] of Object.entries(object(value.aggregations, 'aggregations'))) {
      requireProperty(key);
      if (!VIEW_AGGREGATIONS.includes(aggregation as DbViewAggregation))
        fail('Invalid aggregation');
      result.aggregations[key] = aggregation as DbViewAggregation;
    }
  }
  if (value.compactCounts !== undefined)
    result.compactCounts = unique(
      array(value.compactCounts, 'compact count properties').map(requireProperty),
      'compact count properties',
    );
  const treeLayout = supportsNestedSubItems(result.type);
  if (value.subItemsDisplay !== undefined) {
    const display = value.subItemsDisplay;
    if (display !== 'nested' && display !== 'flat' && display !== 'cards')
      return fail('Invalid sub-item display');
    if (result.type !== 'chart' && (display === 'flat' || display === (treeLayout ? 'nested' : 'cards')))
      result.subItemsDisplay = display;
  }
  if (value.subItemsFilter !== undefined) {
    const filter = value.subItemsFilter;
    if (filter !== 'parents' && filter !== 'all' && filter !== 'children')
      return fail('Invalid sub-item filter');
    if (result.type !== 'chart' && (treeLayout || filter === 'parents'))
      result.subItemsFilter = filter;
  }
  if (value.defaultTemplateId !== undefined)
    result.defaultTemplateId = value.defaultTemplateId === null ? null : id(value.defaultTemplateId);
  return result;
}

function templateById(data: Pick<DbData, 'templates'>, rawId: unknown): DbTemplate {
  const templateId = id(rawId);
  return data.templates?.find((template) => template.id === templateId) ?? fail('Template not found');
}

export function resolveDatabaseRowTemplate(
  data: DbData,
  request: Pick<Extract<DbMutation, { type: 'row.add' }>, 'templateId' | 'viewId'>,
): DbTemplate | undefined {
  const viewId = request.viewId === undefined ? undefined : id(request.viewId);
  const view = viewId === undefined ? undefined
    : data.views.find((view) => view.id === viewId) ?? fail('View not found');
  const selected = request.templateId !== undefined ? request.templateId
    : view?.defaultTemplateId !== undefined ? view.defaultTemplateId : data.defaultTemplateId;
  return selected === undefined || selected === null ? undefined : templateById(data, selected);
}

/** Losslessly adapts the original JSON schema without rewriting stored bytes. */
export function normalizeDatabase(raw: unknown, previous?: DbData): DbData {
  const value = object(raw, 'database');
  if (value.version !== undefined && value.version !== 2) fail('Unsupported database version');
  const legacy = value.version === undefined;
  const previousProperties = previous && new Map(previous.schema.properties.map((entry) => [entry.id, entry]));
  const properties = array(object(value.schema, 'schema').properties, 'properties').map((entry) => {
    if (!previousProperties) return property(entry);
    const raw = object(entry, 'property');
    const existing = typeof raw.id === 'string' ? previousProperties.get(raw.id) : undefined;
    return property(raw, { previous: existing, seedStatus: !existing });
  });
  if (
    !properties.length ||
    properties.length > MAX_DATABASE_PROPERTIES ||
    properties.filter((prop) => prop.type === 'title').length !== 1
  )
    fail('A database must have exactly one title property');
  unique(
    properties.map((prop) => prop.id),
    'property identifiers',
  );
  const uniqueIdProperties = properties.filter(({ type }) => type === 'unique_id');
  if (uniqueIdProperties.length > 1) fail('A database can have only one ID property');
  for (const prop of properties)
    if (
      prop.rollup &&
      properties.find((entry) => entry.id === prop.rollup!.relationPropertyId)?.type !== 'relation'
    )
      fail('Rollup requires a relation property');
  const rows = array(value.rows, 'rows').map((row) => normalizeRow(row, properties, legacy));
  if (rows.length > 10000) fail('Too many rows');
  unique(
    rows.map((row) => row.id),
    'row identifiers',
  );
  unique(
    rows.flatMap((row) => (row.pageId ? [row.pageId] : [])),
    'row page references',
  );
  const rawCounter = previous ? previous.uniqueIdCounter : value.uniqueIdCounter;
  if (rawCounter !== undefined && (typeof rawCounter !== 'number' || !Number.isSafeInteger(rawCounter) || rawCounter < 0))
    fail('Invalid ID counter');
  let uniqueIdCounter = rawCounter as number | undefined;
  if (previous) {
    const numbers = new Map(previous.rows.map(({ id, uniqueNumber }) => [id, uniqueNumber]));
    for (const row of rows) {
      const number = numbers.get(row.id);
      if (number === undefined) delete row.uniqueNumber;
      else row.uniqueNumber = number;
    }
  }
  const assignedNumbers = new Set<number>();
  for (const { uniqueNumber } of rows) {
    if (uniqueNumber === undefined) continue;
    if (assignedNumbers.has(uniqueNumber) || (rawCounter !== undefined && uniqueNumber > (rawCounter as number)))
      fail('Invalid assigned database ID');
    assignedNumbers.add(uniqueNumber);
    uniqueIdCounter = Math.max(uniqueIdCounter ?? 0, uniqueNumber);
  }
  if (uniqueIdProperties.length) {
    uniqueIdCounter ??= 0;
    const unassigned = rows.filter((row) => row.uniqueNumber === undefined)
      .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
    for (const row of unassigned) {
      if (uniqueIdCounter >= Number.MAX_SAFE_INTEGER) fail('No database ID numbers remain');
      row.uniqueNumber = ++uniqueIdCounter;
    }
  }
  if (rows.some((row) => row.parentRowId)) validateRowHierarchy(rows);
  if (rows.some((row) => row.dependsOn) && !dependencyOrder(rows))
    fail('Dependencies cannot contain cycles or missing rows');
  const dependencies = value.dependencies === undefined
    ? undefined
    : dependencySettings(value.dependencies, properties);
  const rawOrder = value.rowPropertyOrder === undefined ? previous?.rowPropertyOrder : value.rowPropertyOrder;
  const rowPropertyIds = new Set(properties.filter(({ type }) => type !== 'title').map(({ id }) => id));
  let rowPropertyOrder: DbData['rowPropertyOrder'];
  if (rawOrder !== undefined) {
    const requested = unique(array(rawOrder, 'row property order').map(id), 'row property order');
    if (requested.length) {
      if (previous && requested.some((propertyId) =>
        !rowPropertyIds.has(propertyId) && !previous.rowPropertyOrder?.includes(propertyId),
      )) fail('Row property order requires non-title properties');
      const order = databaseRowPropertyOrder({ schema: { properties }, rowPropertyOrder: requested });
      if (order.length) rowPropertyOrder = order;
    }
  }
  const rawPins = value.rowPinnedProperties === undefined ? previous?.rowPinnedProperties : value.rowPinnedProperties;
  let rowPinnedProperties: DbData['rowPinnedProperties'];
  if (rawPins !== undefined) {
    const requested = unique(array(rawPins, 'pinned row properties').map(id), 'pinned row properties');
    const pinned = requested.filter((propertyId) => {
      if (rowPropertyIds.has(propertyId)) return true;
      if (!previous || previous.rowPinnedProperties?.includes(propertyId)) return false;
      return fail('Pinned row properties must be non-title properties');
    });
    if (pinned.length > MAX_ROW_PINNED_PROPERTIES) fail('Too many pinned row properties');
    if (pinned.length) rowPinnedProperties = pinned;
  }
  const rowPropertySections = normalizeRowPropertySections(
    value.rowPropertySections,
    rowPropertyOrder ?? [...rowPropertyIds],
    previous,
  );
  let rowPropertyModules = normalizeRowPropertyModules(value.rowPropertyModules, rowPropertyIds, previous);
  if (rowPinnedProperties && rowPropertyModules) {
    const pinned = new Set(rowPinnedProperties);
    const modules = new Set(rowPropertyModules.map(({ propertyId }) => propertyId));
    if (rowPinnedProperties.some((id) => modules.has(id))) {
      if (previous && value.rowPinnedProperties !== undefined && value.rowPropertyModules !== undefined)
        fail('A row property cannot be both pinned and a standalone module');
      if (previous && value.rowPinnedProperties !== undefined)
        rowPropertyModules = rowPropertyModules.filter(({ propertyId }) => !pinned.has(propertyId));
      else rowPinnedProperties = rowPinnedProperties.filter((id) => !modules.has(id));
    }
  }
  const rowPropertyPlacement = value.rowPropertyPlacement === undefined
    ? previous?.rowPropertyPlacement
    : value.rowPropertyPlacement;
  if (rowPropertyPlacement !== undefined && rowPropertyPlacement !== 'main' && rowPropertyPlacement !== 'details')
    fail('Invalid row property placement');
  const rowPageOptions = value.rowPageOptions === undefined
    ? previous?.rowPageOptions
    : normalizeRowPageOptions(value.rowPageOptions);
  const rowLayoutTabs = value.rowLayoutTabs === undefined
    ? previous?.rowLayoutTabs
    : normalizeRowLayoutTabs(value.rowLayoutTabs);
  const rawVisibility = value.rowPropertyVisibility === undefined
    ? previous?.rowPropertyVisibility
    : value.rowPropertyVisibility;
  let rowPropertyVisibility: DbData['rowPropertyVisibility'];
  if (rawVisibility !== undefined) {
    const settings: NonNullable<DbData['rowPropertyVisibility']> = {};
    for (const [rawId, visibility] of Object.entries(object(rawVisibility, 'row property visibility'))) {
      const propertyId = id(rawId);
      if (visibility !== 'hideIfEmpty' && visibility !== 'hide') return fail('Invalid row property visibility');
      if (!rowPropertyIds.has(propertyId)) {
        if (!previous || previous.rowPropertyVisibility?.[propertyId] === visibility) continue;
        return fail('Row property visibility requires a non-title property');
      }
      settings[propertyId] = visibility;
    }
    if (Object.keys(settings).length) {
      rowPropertyVisibility = Object.fromEntries(properties.flatMap(({ id }) => {
        const visibility = settings[id];
        return visibility ? [[id, visibility]] : [];
      }));
    }
  }
  const subItemsEnabled = value.subItemsEnabled;
  if (subItemsEnabled !== undefined && typeof subItemsEnabled !== 'boolean')
    fail('Invalid sub-item setting');
  const defaultView = { id: 'default', name: 'Table', type: 'table' };
  const rowIds = new Set(rows.map((row) => row.id));
  const conditionalPropertyChanges = previous && new Set(previous.schema.properties
    .filter((property) => properties.find(({ id }) => id === property.id)?.type !== property.type)
    .map(({ id }) => id));
  const views = (value.views === undefined ? [defaultView] : array(value.views, 'views')).map((entry) => {
    if (!previous) return view(entry, properties, rowIds, 'stored');
    const input = object(entry, 'view');
    return view(input, properties, rowIds, previous.views.find(({ id }) => id === input.id), conditionalPropertyChanges);
  });
  unique(
    views.map((entry) => entry.id),
    'view identifiers',
  );
  const revision = value.revision === undefined ? 0 : value.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0)
    fail('Invalid database revision');
  if (!views.length) fail('Invalid view count');
  const defaultViewId = value.defaultViewId === undefined ? views[0]!.id : id(value.defaultViewId);
  const viewIds = new Set(views.map(({ id }) => id));
  const retainedSourceViewIds = value.retainedSourceViewIds === undefined ? []
    : unique(array(value.retainedSourceViewIds, 'retained source views').map(id), 'retained source views')
      .filter((viewId) => viewId !== defaultViewId && viewIds.has(viewId));
  if (views.length - retainedSourceViewIds.length > 30 || retainedSourceViewIds.length > 60)
    fail('Invalid view count');
  if (!views.some((entry) => entry.id === defaultViewId)) fail('Unknown default view');
  const templates = value.templates === undefined ? templatesForSchema(previous, properties)
    : array(value.templates, 'templates').map((entry) => normalizeTemplate(entry, properties));
  const templateIds = new Set(unique(templates.map((template) => template.id), 'template identifiers'));
  const inheritedDefault = previous?.defaultTemplateId;
  const defaultTemplateId = value.defaultTemplateId === undefined
    ? inheritedDefault && templateIds.has(inheritedDefault) ? inheritedDefault : undefined
    : value.defaultTemplateId === null ? undefined : id(value.defaultTemplateId);
  if (defaultTemplateId && !templateIds.has(defaultTemplateId)) fail('Template not found');
  for (const view of views) {
    if (view.defaultTemplateId === undefined) {
      const previousDefault = previous?.views.find((entry) => entry.id === view.id)?.defaultTemplateId;
      if (previousDefault === null || (previousDefault && templateIds.has(previousDefault)))
        view.defaultTemplateId = previousDefault;
    }
    if (view.defaultTemplateId && !templateIds.has(view.defaultTemplateId)) fail('Template not found');
  }
  let structureLock: DbData['structureLock'];
  if (value.structureLock !== undefined) {
    const lock = object(value.structureLock, 'database structure lock');
    const unlockedFor = lock.unlockedFor === undefined
      ? []
      : unique(array(lock.unlockedFor, 'unlocked editors').map(id), 'unlocked editors');
    structureLock = unlockedFor.length ? { unlockedFor } : {};
  }
  return {
    version: 2,
    revision: revision as number,
    title: text(value.title === undefined ? '' : value.title, 'database title', 1000),
    schema: { properties },
    rows,
    ...(uniqueIdCounter !== undefined && { uniqueIdCounter }),
    views,
    defaultViewId,
    ...(retainedSourceViewIds.length && { retainedSourceViewIds }),
    ...(templates.length && { templates }),
    ...(defaultTemplateId && { defaultTemplateId }),
    ...(subItemsEnabled === true && { subItemsEnabled }),
    ...(dependencies && { dependencies }),
    ...(rowPropertyVisibility && { rowPropertyVisibility }),
    ...(rowPropertyOrder && { rowPropertyOrder }),
    ...(rowPinnedProperties?.length && { rowPinnedProperties }),
    ...(rowPropertySections && { rowPropertySections }),
    ...(rowPropertyPlacement === 'details' && { rowPropertyPlacement }),
    ...(rowPropertyModules?.length && { rowPropertyModules }),
    ...(rowPageOptions && { rowPageOptions }),
    ...(rowLayoutTabs && { rowLayoutTabs }),
    ...(structureLock && { structureLock }),
  };
}
function templatesForSchema(data: DbData | undefined, properties: DbProperty[]): DbTemplate[] {
  if (!data?.templates?.length) return [];
  const available = new Map(properties.map((property) => [property.id, property]));
  const previous = new Map(data.schema.properties.map((property) => [property.id, property]));
  return data.templates.map((entry) => {
    const cells: DbTemplate['cells'] = {};
    for (const [id, value] of Object.entries(entry.cells)) {
      const old = previous.get(id);
      const next = available.get(id);
      if (!old || !next) continue;
      const converted = convertValue(old, next, value);
      if (converted !== undefined) cells[id] = converted;
    }
    return { ...entry, cells };
  });
}

function convertValue(
  old: DbProperty,
  next: DbProperty,
  value: DbValue | undefined,
): DbValue | undefined {
  if (value === undefined || value === null || value === '') return cell(next, null);
  if (DERIVED.has(next.type)) return undefined;
  if (old.type === next.type && OPTION_TYPES.has(next.type)) {
    const valid = new Set(next.options!.map((option) => option.id));
    return Array.isArray(value)
      ? value.filter((entry) => typeof entry === 'string' && valid.has(entry))
      : typeof value === 'string' && valid.has(value)
        ? value
        : null;
  }
  const labels = (entry: unknown) =>
    old.options?.find((option) => option.id === entry)?.name ?? String(entry);
  if (next.type === 'place') {
    if (old.type === 'place') return cell(next, value);
    const name = (Array.isArray(value) ? value.map(labels).join(', ') : labels(value)).trim();
    return name ? cell(next, [name.slice(0, 300), name.slice(0, 800), null, null]) : null;
  }
  if (['text', 'title', 'url', 'email', 'phone_number', 'date'].includes(next.type))
    return cell(next, old.type === 'place' ? databasePlaceText(value) : Array.isArray(value) ? value.map(labels).join(', ') : labels(value));
  if (next.type === 'number') {
    const number = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(number)) fail('This value cannot be converted to a number');
    return number;
  }
  if (next.type === 'checkbox') {
    if (value === true || value === false) return value;
    if (value === 'true' || value === 'false') return value === 'true';
    fail('This value cannot be converted to a checkbox');
  }
  if (OPTION_TYPES.has(next.type)) {
    const entries = (Array.isArray(value) ? value : [value]).map(labels);
    for (const label of entries)
      if (!next.options!.some((option) => option.name === label))
        next.options!.push(option(label, next.id, next.type));
    const selected = entries.map(
      (label) => next.options!.find((option) => option.name === label)!.id,
    );
    if (next.type !== 'multi_select' && selected.length > 1)
      fail('Multiple selections cannot be converted without losing values');
    return cell(next, next.type === 'multi_select' ? selected : (selected[0] ?? null));
  }
  return cell(next, value);
}

function convertFormValue(old: DbProperty, next: DbProperty, value: DbValue | undefined, restored?: DbValue): DbValue | undefined {
  if (restored !== undefined) return convertValue(next, next, restored);
  if (next.type === 'file' || next.type === 'person') return null;
  if (next.type === 'multi_select' && next.options) {
    const labels = (Array.isArray(value) ? value : [value]).map((entry) =>
      old.options?.find(({ id }) => id === entry)?.name ?? String(entry ?? ''));
    const names = new Set(next.options.map(({ name }) => name));
    for (const label of labels) if (label) names.add(label);
    if (names.size > MAX_DATABASE_PROPERTY_OPTIONS) return null;
  }
  try {
    return convertValue(old, next, value);
  } catch (error) {
    if (!(error instanceof DatabaseValidationError)) throw error;
    if (next.type === 'number' && (old.type === 'text' || isDatabaseFormChoice(old.type))) {
      const label = convertValue(old, { ...next, type: 'text' }, value);
      const number = typeof label === 'string' && label.match(/[-+]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)/)?.[0];
      if (number) {
        const converted = Number(number.replaceAll(',', ''));
        if (Number.isFinite(converted)) return converted;
      }
    }
    return null;
  }
}

function applyPropertyChange(data: DbData, old: DbProperty, next: DbProperty, formChange?: { snapshot?: DbFormPropertySnapshot }) {
  const savedRows = new Map(formChange?.snapshot?.rows.map(([id, createdAt, value]) => [id, { createdAt, value }]));
  const savedTemplates = new Map(formChange?.snapshot?.templates);
  for (const row of data.rows) {
    const stored = row.cells[old.id];
    if (old.type === 'status' && next.type === 'status' && stored === undefined) continue;
    const saved = savedRows.get(row.id);
    const converted = formChange ? convertFormValue(old, next, stored, saved?.createdAt === row.createdAt ? saved.value : undefined)
      : convertValue(old, next, old.type === 'status' && next.type !== 'status' ? databaseStatusValue(old, stored) : stored);
    if (converted === undefined) delete row.cells[old.id];
    else row.cells[old.id] = converted;
  }
  for (const template of data.templates ?? []) {
    if (!Object.hasOwn(template.cells, old.id) && !savedTemplates.has(template.id)) continue;
    const converted = formChange ? convertFormValue(old, next, template.cells[old.id], savedTemplates.get(template.id))
      : convertValue(old, next, template.cells[old.id]);
    if (converted === undefined) delete template.cells[old.id];
    else template.cells[old.id] = converted;
  }
  data.schema.properties[data.schema.properties.indexOf(old)] = next;
  data.dependencies = dependencySettingsForSchema(data.dependencies, data.schema.properties);
  for (const view of data.views) {
    if (old.type !== next.type) {
      removeChartScopeProperty(view, old.id);
      if (next.type === 'button') {
        view.filters = pruneFilterExpressions(view.filters, (filter) => filter.propertyId !== old.id);
        view.sorts = view.sorts.filter(({ propertyId }) => propertyId !== old.id);
        if (view.groupBy === old.id) delete view.groupBy;
        if (view.aggregations) delete view.aggregations[old.id];
      } else if (!databaseDateFilterPropertyAllowed(next))
        view.filters = pruneFilterExpressions(view.filters, (filter) =>
          filter.propertyId !== old.id || !isTypedDatabaseDateFilter(filter));
      if (view.conditionalColors)
        view.conditionalColors = view.conditionalColors.filter(({ condition }) => condition.propertyId !== old.id);
      if (view.groupSettings?.propertyId === old.id) delete view.groupSettings;
      if (view.subGroupSettings?.propertyId === old.id) delete view.subGroupSettings;
      if (view.subGroupBy === old.id && !isBoardGroupProperty(next)) delete view.subGroupBy;
    } else if (isDateRangeRollup(old) && !isDateRangeRollup(next)) {
      if (view.type === 'board') {
        if (view.groupBy === old.id) {
          delete view.groupBy;
          delete view.groupSettings;
        }
        if (view.subGroupBy === old.id) {
          delete view.subGroupBy;
          delete view.subGroupSettings;
        }
      }
      const settings = view.groupSettings;
      if (settings?.propertyId === old.id) {
        if (settings.mode && settings.mode !== 'exact') {
          delete settings.mode;
          delete settings.order;
          delete settings.hidden;
        }
        delete settings.timeZone;
      }
    }
    if (!view.chart) continue;
    if (view.chart.categoryProperty === old.id && !chartPropertyAllowed(next, 'category'))
      delete view.chart.categoryProperty;
    if (view.chart.seriesProperty === old.id && !chartPropertyAllowed(next, 'series'))
      delete view.chart.seriesProperty;
    if (view.chart.valueProperty === old.id) {
      if (!chartPropertyAllowed(next, 'value')) delete view.chart.valueProperty;
      if (view.chart.aggregation && !chartAggregations(view.chart.valueProperty ? next : undefined).includes(view.chart.aggregation))
        delete view.chart.aggregation;
    }
  }
  if (DATABASE_DATE_TYPES.some((type) => type === old.type) &&
      !DATABASE_DATE_TYPES.some((type) => type === next.type))
    for (const view of data.views) {
      if (view.dateProperty === old.id) delete view.dateProperty;
      if (view.timelineEndProperty === old.id) delete view.timelineEndProperty;
    }
  if (old.type === 'place' && next.type !== 'place')
    for (const view of data.views) if (view.mapBy === old.id) delete view.mapBy;
}

function clearChangedFormConditions(raw: unknown, properties: DbProperty[], retyped: ReadonlySet<string>) {
  if (!raw || !retyped.size) return raw;
  const form = object(raw, 'form settings');
  const questions = array(form.questions, 'form questions').map((entry) => {
    const question = object(entry, 'form question');
    if (!question.showWhen) return question;
    const condition = object(question.showWhen, 'form question condition');
    if (typeof condition.propertyId !== 'string' || !retyped.has(condition.propertyId)) return question;
    const parent = properties.find(({ id }) => id === condition.propertyId);
    return parent && isDatabaseFormChoice(parent.type) && parent.options?.some(({ id }) => id === condition.optionId)
      ? question : { ...question, showWhen: undefined };
  });
  return { ...form, questions } as unknown as DbFormView;
}

export function applyDatabaseConditionalColorOperation(
  target: DbView, data: Pick<DbData, 'schema' | 'rows'>, rawOperation: unknown,
): DbView {
  const operation = object(rawOperation, 'conditional color operation');
  const current = target.conditionalColors ?? [];
  const parsedColors = (conditionalColors: unknown[]) =>
    view({ ...target, conditionalColors }, data.schema.properties, new Set(data.rows.map(({ id }) => id)), target)
      .conditionalColors ?? [];
  let next: DbConditionalColorRule[];
  if (operation.type === 'add') {
    const rule = object(operation.rule, 'conditional color');
    const ruleId = id(object(rule.condition, 'conditional color condition').id);
    const existing = current.find(({ condition }) => condition.id === ruleId);
    if (existing) {
      const [comparison] = parsedColors([rule]);
      if (JSON.stringify(existing) !== JSON.stringify(comparison))
        throw new DatabaseConditionalColorConflictError('Conditional color identifier already exists');
      return target;
    }
    next = parsedColors([...current, rule]);
  } else {
    if (operation.type !== 'remove' && operation.type !== 'update' && operation.type !== 'move')
      return fail('Invalid conditional color operation');
    const ruleId = id(operation.id);
    const index = current.findIndex(({ condition }) => condition.id === ruleId);
    if (index < 0) {
      if (operation.type === 'remove') return target;
      throw new DatabaseConditionalColorConflictError('The conditional color no longer exists');
    }
    if (operation.type === 'remove') {
      next = current.filter(({ condition }) => condition.id !== ruleId);
    } else if (operation.type === 'move') {
      const beforeId = operation.beforeId === null ? null : id(operation.beforeId);
      if (beforeId === ruleId) return target;
      const others = current.filter(({ condition }) => condition.id !== ruleId);
      const destination = beforeId === null ? others.length : others.findIndex(({ condition }) => condition.id === beforeId);
      if (destination < 0) throw new DatabaseConditionalColorConflictError('The destination color no longer exists');
      others.splice(destination, 0, current[index]!);
      next = others;
    } else {
      const patch = object(operation.patch, 'conditional color patch');
      const original = current[index]!;
      const filter = patch.condition === undefined ? null : object(patch.condition, 'conditional color condition');
      if (filter && (filter.id !== undefined || filter.propertyId !== undefined))
        return fail('Conditional color property and identifier cannot be changed');
      const newRule = {
        ...original,
        ...patch,
        condition: filter ? { ...filter, id: ruleId, propertyId: original.condition.propertyId } : original.condition,
      };
      next = parsedColors(current.map((rule, position) => position === index ? newRule : rule));
    }
  }
  if (JSON.stringify(current) === JSON.stringify(next)) return target;
  const updated = { ...target };
  if (next.length) updated.conditionalColors = next;
  else delete updated.conditionalColors;
  return updated;
}

function ensureMapPlace(data: DbData, viewId: string, label?: string) {
  if (data.schema.properties.some(({ type }) => type === 'place')) return;
  const base = label === undefined ? 'Location' : text(label, 'map property name', MAX_DATABASE_PROPERTY_NAME_LENGTH).trim();
  if (!base) fail('Property name is required');
  const prefix = `map-${data.revision}-${viewId}`.slice(0, 108);
  const properties = data.schema.properties;
  let propertyId = prefix;
  for (let index = 2; properties.some(({ id }) => id === propertyId); index++) propertyId = `${prefix}-${index}`;
  let name = base;
  for (let index = 2; properties.some((property) => property.name === name); index++) {
    const suffix = ` ${index}`;
    name = `${base.slice(0, MAX_DATABASE_PROPERTY_NAME_LENGTH - suffix.length)}${suffix}`;
  }
  properties.push(property({ id: propertyId, type: 'place', name }));
}

/** Permit earlier excess links to remain or be removed while enforcing the limit on new links. */
export function databaseRelationLimitsAllowChanges(before: DbData, after: DbData): boolean {
  const capped = after.schema.properties.filter(({ relation }) => relation?.limit === 1);
  if (!capped.length) return true;
  const beforeTargets = new Map(before.schema.properties.map(({ id, relation }) => [id, relation?.databaseId]));
  const allowedExisting = new Set(capped.filter(({ id, relation }) => beforeTargets.get(id) === relation?.databaseId)
    .map(({ id }) => id));
  const permits = <T extends Pick<DbRow, 'id' | 'cells'>>(beforeEntries: readonly T[], afterEntries: readonly T[]) => {
    const original = new Map(beforeEntries.map(({ id, cells }) => [id, cells]));
    return afterEntries.every(({ id, cells }) => capped.every(({ id: propertyId }) => {
      const value = cells[propertyId];
      if (!Array.isArray(value) || value.length <= 1) return true;
      const previous = allowedExisting.has(propertyId) ? original.get(id)?.[propertyId] : undefined;
      return Array.isArray(previous) && (value.length < previous.length
        ? value.every((member) => previous.includes(member))
        : value.length === previous.length && value.every((member, index) => member === previous[index]));
    }));
  };
  return permits(before.rows, after.rows) && permits(before.templates ?? [], after.templates ?? []);
}

/** Granular replay against the latest revision; also used for client optimism. */
export function applyDatabaseMutation(
  raw: DbData,
  rawAction: DbMutation,
  actorId?: string,
  now = new Date(),
  formHistory: readonly DbFormPropertySnapshot[] = [],
): DbData {
  const data = normalizeDatabase(raw),
    action = object(rawAction, 'mutation') as unknown as DbMutation;
  const stamp = now.toISOString();
  if (actorId !== undefined) id(actorId);
  const findRow = (rowId: string) =>
    data.rows.find((row) => row.id === id(rowId)) ?? fail('Row not found');
  const findProperty = (propertyId: string) =>
    data.schema.properties.find((prop) => prop.id === id(propertyId)) ?? fail('Property not found');
  const findView = (viewId: string) =>
    data.views.find((entry) => entry.id === id(viewId)) ?? fail('View not found');
  if (
    typeof action.type === 'string' &&
    (action.type === 'database.subItems' ||
      action.type === 'database.dependencies' ||
      action.type === 'database.rowLayout.reset' ||
      action.type === 'database.rowLayout.tabs' ||
      action.type === 'database.propertyVisibility' ||
      action.type === 'database.rowProperty.pin' ||
      action.type === 'database.rowProperty.move' ||
      action.type === 'database.rowProperty.section' ||
      action.type === 'database.rowProperty.placement' ||
      action.type === 'database.rowProperty.module' ||
      action.type === 'database.rowPage.options' ||
      action.type.startsWith('view.') ||
      action.type.startsWith('template.') ||
      action.type.startsWith('property.')) &&
    structureLockedFor(data, actorId)
  ) throw new DatabaseStructureLockedError();
  const configureSubItems = (enabled: unknown) => {
    if (typeof enabled !== 'boolean') fail('Invalid sub-item setting');
    if (enabled) {
      if (!data.subItemsEnabled) data.views = data.views.map((view) => withDefaultSubItemFilter(view, true));
      data.subItemsEnabled = true;
    } else delete data.subItemsEnabled;
  };
  const configureDependencies = (config: unknown) => {
    const next = dependencySettings(config, data.schema.properties);
    if (next) data.dependencies = next;
    else delete data.dependencies;
  };
  const normalizeCellEdits = (raw: unknown, mode: 'replace' | 'add' | 'remove') =>
    Object.entries(object(raw, 'cells')).map(([key, value]) => {
      const prop = findProperty(key);
      if (DERIVED.has(prop.type)) fail('Computed properties are read-only');
      const normalized = cell(prop, value)!;
      if (mode !== 'replace' && (!Array.isArray(value) || !Array.isArray(normalized)))
        fail('Adding or removing values requires an array property and array values');
      return [key, normalized] as const;
    });
  const buttonCells = (edits: readonly DbButtonEdit[]) => edits.flatMap(({ propertyId, propertyType, value, formula }) => {
    const target = findProperty(propertyId);
    if (target.type !== propertyType) return fail('A button target property has changed type');
    return propertyType !== 'person' && formula === undefined ? [[propertyId, cell(target, value)!] as const] : [];
  });
  const validateButton = (settings: DbButtonSettings) => {
    for (const edits of databaseButtonRowEdits(settings).values()) buttonCells(edits);
    if (databaseButtonEdits(settings).some(({ formula, propertyType }) =>
      formula !== undefined && buttonFormulaOutputError(formula, propertyType, data.schema.properties)))
      fail('The button formula must return a value compatible with the target property');
    const recipients = settings.notify?.recipients;
    if (recipients?.kind === 'property' && findProperty(recipients.propertyId).type !== 'person')
      fail('Button recipients must use a People property');
    if (Array.isArray(settings.notify?.message))
      for (const part of settings.notify.message)
        if (part.type === 'property' && !buttonMessageProperty(findProperty(part.propertyId)))
          fail('This property cannot be mentioned in a button notification');
    for (const { message } of databaseButtonConfirmations(settings).values()) {
      if (!Array.isArray(message)) continue;
      for (const part of message)
        if (part.type === 'property' && !buttonMessageProperty(findProperty(part.propertyId)))
          fail('This property cannot be mentioned in a button confirmation');
    }
  };
  const applyRowEdits = (
    edits: Array<{ row: DbRow; cells: ReturnType<typeof normalizeCellEdits> }>,
    mode: 'replace' | 'add' | 'remove',
  ) => {
    const schedule = data.dependencies;
    const previousSchedules = new Map<DbRow, DbRow['cells']>();
    let anyChanged = false;
    for (const { row, cells } of edits) {
      if (schedule?.startPropertyId && cells.some(([key]) =>
        key === schedule.startPropertyId || key === schedule.endPropertyId))
        previousSchedules.set(row, { ...row.cells });
      let changed = false;
      for (const [key, value] of cells) {
        const previous = row.cells[key];
        let next = value;
        if (mode !== 'replace') {
          const current = Array.isArray(previous) ? previous : [];
          const patch = value as Extract<DbValue, unknown[]>;
          if (!current.length && (mode === 'remove' || !patch.length)) continue;
          if (mode === 'add') next = [...new Set([...current, ...patch])];
          else {
            const removed = new Set(patch);
            next = current.filter((member) => !removed.has(member));
          }
        }
        if (JSON.stringify(previous) === JSON.stringify(next)) continue;
        row.cells[key] = next;
        changed = true;
      }
      if (!changed) continue;
      row.updatedAt = stamp;
      if (actorId) row.updatedBy = actorId;
      anyChanged = true;
    }
    if (anyChanged && previousSchedules.size) rescheduleDatabaseRows(data, previousSchedules, stamp, actorId, fail);
    return anyChanged;
  };

  switch (action.type) {
    case 'row.history':
    case 'property.relationInverse':
      return data;
    case 'database.rowLayout.reset': {
      if (!DATABASE_ROW_LAYOUT_FIELDS.some((field) => data[field] !== undefined)) return data;
      for (const field of DATABASE_ROW_LAYOUT_FIELDS) delete data[field];
      break;
    }
    case 'database.rowLayout.tabs': {
      const operation = object(action.operation, 'row layout tab operation');
      const settings = data.rowLayoutTabs ?? { enabled: false, tabs: [] };
      const { tabs } = settings;
      if (operation.type === 'mode') {
        if (typeof operation.tabbed !== 'boolean') return fail('Invalid row layout tab mode');
        if (settings.enabled === operation.tabbed) return data;
        settings.enabled = operation.tabbed;
      } else if (operation.type === 'add') {
        const tab = rowLayoutTab(operation.tab);
        const existing = tabs.find(({ id }) => id === tab.id);
        if (existing) {
          if (existing.name === tab.name && existing.sourceId === tab.sourceId && existing.viewId === tab.viewId &&
              existing.relationPropertyId === tab.relationPropertyId)
            return data;
          return fail('Row layout tab identifier already exists');
        }
        tabs.push(tab);
      } else if (operation.type === 'delete' || operation.type === 'rename' || operation.type === 'relation' || operation.type === 'move') {
        const tabId = id(operation.id);
        const source = tabs.findIndex(({ id }) => id === tabId);
        if (operation.type === 'delete') {
          if (source < 0) return data;
          tabs.splice(source, 1);
        } else {
          const tab = tabs[source] ?? fail('Row layout tab not found');
          if (operation.type === 'rename') {
            const name = rowLayoutTabName(operation.name);
            if (tab.name === name) return data;
            tab.name = name;
          } else if (operation.type === 'relation') {
            const propertyId = operation.propertyId === null ? undefined : id(operation.propertyId);
            if (tab.relationPropertyId === propertyId) return data;
            if (propertyId === undefined) delete tab.relationPropertyId;
            else tab.relationPropertyId = propertyId;
          } else {
            const targetId = id(operation.targetId);
            const target = tabs.findIndex(({ id }) => id === targetId);
            if (target < 0) return fail('Row layout target tab not found');
            if (operation.position !== 'before' && operation.position !== 'after') return fail('Invalid tab move position');
            if (!moveRelative(tabs, source, target, operation.position)) return data;
          }
        }
      } else return fail('Invalid row layout tab operation');
      data.rowLayoutTabs = normalizeRowLayoutTabs(settings);
      break;
    }
    case 'database.lock': {
      if (
        typeof action.locked !== 'boolean' ||
        (action.scope !== 'everyone' && action.scope !== 'personal')
      ) fail('Invalid database structure lock');
      if (action.scope === 'everyone') {
        if (action.locked) {
          if (data.structureLock) return data;
          data.structureLock = {};
        } else {
          if (!data.structureLock) return data;
          delete data.structureLock;
        }
        break;
      }
      const editor = actorId ?? fail('A personal database lock requires an editor');
      if (!data.structureLock || action.locked === structureLockedFor(data, editor)) return data;
      const unlockedFor = data.structureLock.unlockedFor ?? [];
      data.structureLock = {
        unlockedFor: action.locked
          ? unlockedFor.filter((userId) => userId !== editor)
          : [...unlockedFor, editor],
      };
      break;
    }
    case 'database.subItems': {
      const wasEnabled = data.subItemsEnabled;
      configureSubItems(action.enabled);
      if (data.subItemsEnabled === wasEnabled) return data;
      break;
    }
    case 'database.dependencies': {
      const previous = data.dependencies;
      configureDependencies(action.config);
      if (JSON.stringify(data.dependencies) === JSON.stringify(previous)) return data;
      break;
    }
    case 'database.propertyVisibility': {
      const property = findProperty(action.propertyId);
      if (property.type === 'title') fail('The title property is always shown on row pages');
      const visibility = action.visibility;
      if (visibility !== 'hideIfEmpty' && visibility !== 'hide' && visibility !== 'show')
        fail('Invalid row property visibility');
      const current = data.rowPropertyVisibility?.[property.id] ?? 'show';
      if (visibility === current) return data;
      if (visibility === 'show') delete data.rowPropertyVisibility![property.id];
      else (data.rowPropertyVisibility ??= {})[property.id] = visibility;
      break;
    }
    case 'database.rowProperty.move': {
      const property = findProperty(action.propertyId);
      const target = findProperty(action.targetId);
      if (property.type === 'title' || target.type === 'title')
        fail('The title property has a fixed position on row pages');
      const { position, scope } = action;
      if (position !== 'before' && position !== 'after') fail('Invalid row property move position');
      if (scope !== undefined && scope !== 'pinned' && scope !== 'section')
        fail('Invalid row property move scope');
      if (scope === 'section') {
        const sourceSection = data.rowPropertySections?.find(({ propertyIds }) => propertyIds.includes(property.id));
        const targetSection = data.rowPropertySections?.find(({ propertyIds }) => propertyIds.includes(target.id));
        if (!sourceSection || !targetSection) return fail('Both row properties must belong to sections');
        const sourceIndex = sourceSection.propertyIds.indexOf(property.id);
        const targetIndex = targetSection.propertyIds.indexOf(target.id);
        if (sourceSection === targetSection) {
          if (!moveRelative(sourceSection.propertyIds, sourceIndex, targetIndex, position)) return data;
        } else {
          sourceSection.propertyIds.splice(sourceIndex, 1);
          targetSection.propertyIds.splice(targetIndex + Number(position === 'after'), 0, property.id);
        }
        break;
      }
      const order = scope === 'pinned' ? (data.rowPinnedProperties ?? []) : databaseRowPropertyOrder(data);
      const sourceIndex = order.indexOf(property.id);
      const targetIndex = order.indexOf(target.id);
      if (sourceIndex < 0 || targetIndex < 0) fail('Both row properties must be pinned');
      if (!moveRelative(order, sourceIndex, targetIndex, position)) return data;
      if (scope === undefined) data.rowPropertyOrder = order;
      break;
    }
    case 'database.rowProperty.pin': {
      const property = findProperty(action.propertyId);
      if (property.type === 'title') fail('The title property has a fixed position on row pages');
      if (typeof action.pinned !== 'boolean') fail('Invalid row property pin setting');
      const pinned = data.rowPinnedProperties ?? [];
      if (action.pinned === pinned.includes(property.id)) return data;
      if (action.pinned) {
        if (pinned.length >= MAX_ROW_PINNED_PROPERTIES) fail('Too many pinned row properties');
        data.rowPinnedProperties = [...pinned, property.id];
        data.rowPropertyModules = data.rowPropertyModules?.filter(({ propertyId }) => propertyId !== property.id);
      } else {
        data.rowPinnedProperties = pinned.filter((id) => id !== property.id);
      }
      break;
    }
    case 'database.rowProperty.module': {
      const operation = object(action.operation, 'row property module operation');
      const property = findProperty(id(operation.propertyId));
      if (property.type === 'title') fail('The title property has a fixed position on row pages');
      const modules = data.rowPropertyModules ?? [];
      const source = modules.find(({ propertyId }) => propertyId === property.id);
      if (operation.type === 'set') {
        const area = operation.area;
        if (area !== 'main' && area !== 'details' && area !== null) return fail('Invalid row property module area');
        if ((source?.area ?? null) === area) return data;
        const remaining = modules.filter(({ propertyId }) => propertyId !== property.id);
        if (area === null) data.rowPropertyModules = remaining;
        else {
          data.rowPinnedProperties = data.rowPinnedProperties?.filter((id) => id !== property.id);
          data.rowPropertyModules = [...remaining, { propertyId: property.id, area }];
        }
      } else if (operation.type === 'move') {
        const targetId = id(operation.targetId);
        const target = modules.find(({ propertyId }) => propertyId === targetId);
        if (!source || !target || source.area !== target.area)
          return fail('Both standalone modules must be in the same area');
        const position = operation.position;
        if (position !== 'before' && position !== 'after') return fail('Invalid row property module move position');
        const ordered = modules.filter(({ area }) => area === source.area);
        if (!moveRelative(ordered, ordered.indexOf(source), ordered.indexOf(target), position)) return data;
        let index = 0;
        data.rowPropertyModules = modules.map((module) => module.area === source.area ? ordered[index++]! : module);
      } else fail('Invalid row property module operation');
      break;
    }
    case 'database.rowProperty.placement': {
      const { placement } = action;
      if (placement !== 'main' && placement !== 'details') fail('Invalid row property placement');
      if ((data.rowPropertyPlacement ?? 'main') === placement) return data;
      if (placement === 'details') data.rowPropertyPlacement = placement;
      else delete data.rowPropertyPlacement;
      break;
    }
    case 'database.rowPage.options': {
      const options = normalizeRowPageOptions(action.patch, data.rowPageOptions);
      if (JSON.stringify(options) === JSON.stringify(data.rowPageOptions)) return data;
      data.rowPageOptions = options;
      break;
    }
    case 'database.rowProperty.section': {
      const operation = object(action.operation, 'row property section operation');
      const sections = data.rowPropertySections ?? [];
      const sectionIndex = (rawId: unknown) => {
        const sectionId = id(rawId);
        return sections.findIndex((section) => section.id === sectionId);
      };
      switch (operation.type) {
        case 'add': {
          const sectionId = id(operation.id);
          const name = rowPropertySectionName(operation.name);
          const existing = sections.find((section) => section.id === sectionId);
          if (existing) {
            if (existing.name === name) return data;
            fail('Row property section already exists with a different name');
          }
          const propertyIds = sections.length ? [] : databaseRowPropertyOrder(data);
          data.rowPropertySections = [...sections, { id: sectionId, name, propertyIds }];
          break;
        }
        case 'rename': {
          const section = sections[sectionIndex(operation.id)] ?? fail('Row property section not found');
          const name = rowPropertySectionName(operation.name);
          if (name === section.name) return data;
          section.name = name;
          break;
        }
        case 'delete': {
          const index = sectionIndex(operation.id);
          if (index < 0) return data;
          const [removed] = sections.splice(index, 1);
          if (!sections.length) data.rowPropertyOrder = removed!.propertyIds;
          else if (index === 0) sections[0]!.propertyIds.unshift(...removed!.propertyIds);
          else sections[index - 1]!.propertyIds.push(...removed!.propertyIds);
          break;
        }
        case 'move': {
          const source = sectionIndex(operation.id);
          const target = sectionIndex(operation.targetId);
          if (source < 0 || target < 0) fail('Row property section not found');
          const position = operation.position;
          if (position !== 'before' && position !== 'after') return fail('Invalid row property section move position');
          if (!moveRelative(sections, source, target, position)) return data;
          break;
        }
        case 'assign': {
          const property = findProperty(id(operation.propertyId));
          if (property.type === 'title') fail('The title property has a fixed position on row pages');
          const target = sections[sectionIndex(operation.sectionId)] ?? fail('Row property section not found');
          const current = sections.find(({ propertyIds }) => propertyIds.includes(property.id));
          if (current === target) return data;
          if (current) current.propertyIds = current.propertyIds.filter((id) => id !== property.id);
          target.propertyIds.push(property.id);
          break;
        }
        default:
          fail('Invalid row property section operation');
      }
      break;
    }
    case 'template.add': {
      const template = normalizeTemplate(action.template, data.schema.properties);
      const existing = data.templates?.find((entry) => entry.id === template.id);
      if (existing) {
        if (JSON.stringify(existing) === JSON.stringify(template)) return data;
        fail('Template already exists with a different definition');
      }
      validateTemplateContent(template.content);
      (data.templates ??= []).push(template);
      break;
    }
    case 'template.update': {
      const template = templateById(data, action.id);
      const patch = object(action.patch, 'template patch');
      if (patch.id !== undefined && patch.id !== template.id)
        fail('Template identifiers are immutable');
      const next = normalizeTemplate({ ...template, ...patch, id: template.id }, data.schema.properties);
      if (JSON.stringify(next) === JSON.stringify(template)) return data;
      if (next.content !== template.content) validateTemplateContent(next.content);
      data.templates![data.templates!.indexOf(template)] = next;
      break;
    }
    case 'template.delete': {
      const templateId = id(action.id);
      if (!data.templates?.some((entry) => entry.id === templateId)) return data;
      data.templates = data.templates.filter((entry) => entry.id !== templateId);
      if (data.defaultTemplateId === templateId) delete data.defaultTemplateId;
      for (const view of data.views)
        if (view.defaultTemplateId === templateId) delete view.defaultTemplateId;
      break;
    }
    case 'template.duplicate': {
      const source = templateById(data, action.id);
      const newId = id(action.newId);
      if (newId === source.id) fail('Use a different template identifier');
      const copy = normalizeTemplate({
        ...source,
        id: newId,
        name: action.name === undefined ? source.name : action.name,
      }, data.schema.properties);
      const templates = data.templates!;
      const existing = templates.find((entry) => entry.id === newId);
      if (existing) {
        if (JSON.stringify(copy) === JSON.stringify(existing)) return data;
        fail('Template already exists with a different definition');
      }
      templates.splice(templates.indexOf(source) + 1, 0, copy);
      break;
    }
    case 'template.default': {
      const target = action.viewId === undefined ? undefined : findView(action.viewId);
      if (
        (action.inherit !== undefined && typeof action.inherit !== 'boolean') ||
        (action.inherit && (!target || action.id !== null))
      ) fail('Invalid template default');
      const next = action.id === null ? null : templateById(data, action.id).id;
      if (target) {
        if (action.inherit) {
          if (target.defaultTemplateId === undefined) return data;
          delete target.defaultTemplateId;
        } else {
          if (target.defaultTemplateId === next) return data;
          target.defaultTemplateId = next;
        }
      } else {
        if ((data.defaultTemplateId ?? null) === next) return data;
        if (next === null) delete data.defaultTemplateId;
        else data.defaultTemplateId = next;
      }
      break;
    }
    case 'row.add': {
      const row = normalizeRow({ ...action.row, uniqueNumber: undefined }, data.schema.properties, false);
      if (row.pageId) fail('Row pages are assigned by the server');
      const existing = data.rows.find((entry) => entry.id === row.id);
      if (existing) {
        if ((action.templateId === undefined || action.templateId === null) &&
            !existing.templateRequestHash &&
            existing.parentRowId === row.parentRowId &&
            existing.pageFullWidth === row.pageFullWidth &&
            JSON.stringify(existing.dependsOn) === JSON.stringify(row.dependsOn) &&
            JSON.stringify(existing.cells) === JSON.stringify(row.cells)) return data;
        fail('Row already exists');
      }
      const template = resolveDatabaseRowTemplate(data, action);
      if (template) {
        const title = data.schema.properties.find((prop) => prop.type === 'title')!;
        row.cells = { [title.id]: template.name, ...template.cells, ...row.cells };
      }
      if (row.parentRowId && !data.subItemsEnabled) fail('Sub-items are disabled');
      if (row.dependsOn && !data.dependencies) fail('Dependencies are disabled');
      row.createdAt = stamp;
      row.updatedAt = stamp;
      if (actorId) row.createdBy = row.updatedBy = actorId;
      data.rows.push(row);
      break;
    }
    case 'row.runButton': {
      const settings = databaseButtonForRun(data, action);
      if (action.phase || settings.order || settings.rowEdits?.length ||
          settings.edits?.some(({ formula, propertyType, mode }) => formula !== undefined || propertyType === 'person' || mode)) return data;
      const cells = buttonCells(settings.edits ?? []);
      if (!applyRowEdits([{ row: findRow(action.id), cells }], 'replace')) return data;
      break;
    }
    case 'row.update':
    case 'row.bulkUpdate': {
      const mode = action.type === 'row.update' || action.mode === undefined ? 'replace' : action.mode;
      if (mode !== 'replace' && mode !== 'add' && mode !== 'remove') fail('Invalid bulk cell update mode');
      const rowsById = action.type === 'row.bulkUpdate' ? new Map(data.rows.map((row) => [row.id, row])) : undefined;
      const selected = action.type === 'row.bulkUpdate'
        ? normalizeBulkDatabaseRowIds(action.ids).map((key) => rowsById!.get(key) ?? fail('Row not found'))
        : [findRow(action.id)];
      const cells = normalizeCellEdits(action.cells, mode);
      if (!applyRowEdits(selected.map((row) => ({ row, cells })), mode)) return data;
      break;
    }
    case 'row.paste': {
      const paste = normalizeDatabasePaste(action);
      if (paste.viewId !== undefined && findView(paste.viewId).type !== 'table') fail('Table view required');
      if (data.rows.length + paste.append.length > 10000) fail('Too many rows');
      const rows = new Map(data.rows.map((row) => [row.id, row]));
      const edits = paste.updates.map(({ id, cells }) => ({
        row: rows.get(id) ?? fail('Row not found'), cells: normalizeCellEdits(cells, 'replace'),
      }));
      const appended = paste.append.map<DbRow>(({ id, cells }) => {
        if (rows.has(id)) fail('Row already exists');
        return {
          id,
          cells: Object.fromEntries(normalizeCellEdits(cells, 'replace')),
          createdAt: stamp, updatedAt: stamp,
          ...(actorId && { createdBy: actorId, updatedBy: actorId }),
        };
      });
      if (!applyRowEdits(edits, 'replace') && !appended.length) return data;
      data.rows.push(...appended);
      break;
    }
    case 'row.pageWidth': {
      const row = findRow(action.id);
      const { rowFullWidth } = action;
      if (rowFullWidth !== null && typeof rowFullWidth !== 'boolean') fail('Invalid row page width');
      if (row.pageFullWidth === (rowFullWidth ?? undefined)) return data;
      if (rowFullWidth === null) delete row.pageFullWidth;
      else row.pageFullWidth = rowFullWidth;
      break;
    }
    case 'row.dependency': {
      if (!data.dependencies) fail('Dependencies are disabled');
      if (typeof action.enabled !== 'boolean') fail('Invalid dependency setting');
      const row = findRow(action.id);
      const predecessorId = id(action.predecessorId);
      const previous = row.dependsOn ?? [];
      if (previous.includes(predecessorId) === action.enabled) return data;
      if (action.enabled) {
        findRow(predecessorId);
        row.dependsOn = [...previous, predecessorId];
        rescheduleDependencies(data, row, undefined, stamp, actorId, fail);
      } else {
        const remaining = previous.filter((id) => id !== predecessorId);
        if (remaining.length) row.dependsOn = remaining;
        else delete row.dependsOn;
      }
      row.updatedAt = stamp;
      if (actorId) row.updatedBy = actorId;
      break;
    }
    case 'row.reparent': {
      if (!data.subItemsEnabled) fail('Sub-items are disabled');
      const row = findRow(action.id);
      const parent = action.parentRowId === null ? undefined : findRow(action.parentRowId);
      if (row.parentRowId === parent?.id) return data;
      if (parent) row.parentRowId = parent.id;
      else delete row.parentRowId;
      row.updatedAt = stamp;
      if (actorId) row.updatedBy = actorId;
      break;
    }
    case 'row.delete':
    case 'row.bulkDelete': {
      const selected = action.type === 'row.bulkDelete' ? normalizeBulkDatabaseRowIds(action.ids) : [id(action.id)];
      const existing = new Set(data.rows.map(({ id }) => id));
      if (selected.some((key) => !existing.has(key))) {
        if (action.type === 'row.delete') return data;
        return fail('Row not found');
      }
      const removed = new Set(selected);
      if (data.subItemsEnabled)
        for (const child of rowDescendants(databaseRowChildren(data.rows), selected)) removed.add(child.id);
      data.rows = data.rows.filter((row) => !removed.has(row.id));
      if (!data.subItemsEnabled)
        for (const row of data.rows)
          if (row.parentRowId && removed.has(row.parentRowId)) delete row.parentRowId;
      const remainingIds = new Set(data.rows.map(({ id }) => id));
      data.rows = data.rows.map((row) => pruneDependencyLinks(row, remainingIds));
      break;
    }
    case 'row.duplicate': {
      const row = findRow(action.id),
        newId = id(action.newId);
      if (newId === row.id) return data;
      const parentRowId = data.subItemsEnabled ? row.parentRowId : undefined;
      const existing = data.rows.find((entry) => entry.id === newId);
      if (existing) {
        if (existing.parentRowId === parentRowId &&
            JSON.stringify(existing.cells) === JSON.stringify(row.cells)) return data;
        fail('Row already exists');
      }
      const copies = databaseRowCopies(data, row, newId);
      if (data.rows.length + copies.length > 10000) fail('Too many rows');
      const copyIds = new Map(copies.map(({ row, copyId }) => [row.id, copyId]));
      const existingIds = new Set(data.rows.map(({ id }) => id));
      if (copies.some(({ copyId }) => existingIds.has(copyId))) fail('Row already exists');
      const duplicates = copies.map(({ row: source, copyId }) => copyDatabaseRow(data, source, copyId, copyIds, stamp, actorId));
      data.rows.splice(data.rows.indexOf(row) + 1, 0, ...duplicates);
      break;
    }
    case 'row.bulkDuplicate': {
      const groups = databaseBulkRowCopyGroups(data, action.rows);
      const copies = [...groups.values()].flat();
      const copyIds = new Map(copies.map(({ row, copyId }) => [row.id, copyId]));
      const existing = new Map(data.rows.map((row) => [row.id, row]));
      const matched = copies.filter(({ copyId }) => existing.has(copyId));
      if (matched.length) {
        if (matched.length === copies.length && matched.every(({ row: source, copyId }) => {
          const current = existing.get(copyId)!;
          const expected = copyDatabaseRow(data, source, copyId, copyIds, stamp, actorId);
          return current.parentRowId === expected.parentRowId && current.pageFullWidth === expected.pageFullWidth &&
            JSON.stringify(current.cells) === JSON.stringify(expected.cells) &&
            JSON.stringify(current.dependsOn) === JSON.stringify(expected.dependsOn);
        })) return data;
        fail('Row already exists');
      }
      if (data.rows.length + copies.length > 10000) fail('Too many rows');
      const updated: DbRow[] = [];
      for (const row of data.rows) {
        updated.push(row);
        for (const { row: source, copyId } of groups.get(row.id) ?? [])
          updated.push(copyDatabaseRow(data, source, copyId, copyIds, stamp, actorId));
      }
      data.rows = updated;
      break;
    }
    case 'row.move': {
      const row = findRow(action.id);
      if (action.beforeId === row.id) break;
      if (action.beforeId !== null) findRow(action.beforeId);
      data.rows = data.rows.filter((entry) => entry.id !== row.id);
      const position =
        action.beforeId === null
          ? data.rows.length
          : data.rows.findIndex((entry) => entry.id === action.beforeId);
      data.rows.splice(position, 0, row);
      break;
    }
    case 'property.add': {
      const prop = property(action.property, { seedStatus: true }),
        existing = data.schema.properties.find((entry) => entry.id === prop.id);
      if (existing) {
        if (JSON.stringify(existing) === JSON.stringify(prop)) return data;
        if (prop.type === 'status' && action.property.options === undefined && existing.options?.length === 0 &&
            JSON.stringify(existing) === JSON.stringify({ ...prop, options: [], statusDefaultOptionId: undefined })) return data;
        fail('Property already exists with a different definition');
      }
      if (prop.type === 'title') fail('Title is immutable');
      if (prop.button) validateButton(prop.button);
      if (action.placement !== undefined) {
        const placement = object(action.placement, 'property placement');
        const target =
          data.views.find((view) => view.id === id(placement.viewId)) ?? fail('View not found');
        const anchor = target.propertyOrder.indexOf(findProperty(id(placement.anchorId)).id);
        if (anchor < 0 || (placement.side !== 'left' && placement.side !== 'right'))
          fail('Invalid property placement');
        const titleId = data.schema.properties.find(({ type }) => type === 'title')!.id;
        const hidden = new Set(target.hiddenProperties);
        const visible = () => target.propertyOrder.filter((key) => key === titleId || !hidden.has(key));
        const frozenIndex = target.type === 'table' && target.frozenThrough
          ? visible().indexOf(target.frozenThrough) : -1;
        target.propertyOrder.splice(anchor + (placement.side === 'right' ? 1 : 0), 0, prop.id);
        // An insert retains the frozen column count; duplicate can grow it.
        if (frozenIndex >= 0) target.frozenThrough = visible()[frozenIndex];
      }
      data.schema.properties.push(prop);
      break;
    }
    case 'property.duplicate': {
      const source = findProperty(action.id);
      if (source.type === 'title' || source.type === 'relation' || source.type === 'unique_id') fail('This property cannot be duplicated');
      const newId = id(action.newId);
      if (newId === source.id) fail('Use a different property identifier');
      const optionNames = new Set<string>();
      const options = source.options?.filter(({ name }) => {
        const key = name.toLowerCase();
        if (optionNames.has(key)) return false;
        optionNames.add(key);
        return true;
      });
      const copy = property({ ...source, id: newId, name: duplicatePropertyName(source.name), options });
      const existing = data.schema.properties.find(({ id }) => id === newId);
      if (existing) {
        if (JSON.stringify(existing) === JSON.stringify(copy)) return data;
        fail('Property already exists with a different definition');
      }

      if (action.viewId !== undefined) {
        const target = findView(action.viewId);
        const index = target.propertyOrder.indexOf(source.id);
        target.propertyOrder.splice(index + 1, 0, newId);
        const width = target.widths[source.id];
        if (width !== undefined) target.widths[newId] = width;
        if (target.frozenThrough === source.id) target.frozenThrough = newId;
        if (target.type === 'timeline') {
          const columns = timelineColumns(data.schema.properties, target.timelineColumns);
          const columnIndex = columns.findIndex(({ propertyId }) => propertyId === source.id);
          const sourceWidth = columns[columnIndex]?.width;
          columns.splice(columnIndex + 1, 0, {
            propertyId: newId, visible: true, ...(sourceWidth !== undefined && { width: sourceWidth }),
          });
          target.timelineColumns = columns;
        }
      } else {
        const order = databaseRowPropertyOrder(data);
        order.splice(order.indexOf(source.id) + 1, 0, newId);
        data.rowPropertyOrder = order;
      }
      const section = data.rowPropertySections?.find(({ propertyIds }) => propertyIds.includes(source.id));
      if (section) section.propertyIds.splice(section.propertyIds.indexOf(source.id) + 1, 0, newId);

      data.schema.properties.push(copy);
      break;
    }
    case 'property.option.add': {
      const prop = findProperty(action.id);
      if (!OPTION_TYPES.has(prop.type)) fail('This property does not support options');
      const value = object(action.option, 'option');
      if (!COLORS.includes(value.color as DbOptionColor)) fail('Invalid option color');
      const added = option(value, prop.id, prop.type);
      if (!added.name.trim()) fail('Option names cannot be empty');
      const existing = prop.options!.find((entry) => entry.id === added.id);
      if (existing) {
        if (existing.name === added.name && existing.color === added.color &&
            (value.statusCategory === undefined || existing.statusCategory === added.statusCategory)) return data;
        fail('Option already exists with a different definition');
      }
      // Two editors can create the same label with independently generated IDs.
      // Keep the durable identity so the caller can select it from this response.
      const existingName = prop.options!.find((entry) => entry.name === added.name);
      if (existingName) {
        if (added.statusCategory && value.statusCategory !== undefined && existingName.statusCategory !== added.statusCategory)
          fail('Status option already exists in a different category');
        return data;
      }
      if (prop.options!.length >= MAX_DATABASE_PROPERTY_OPTIONS) fail('Too many options');
      prop.options!.push(added);
      break;
    }
    case 'property.option.color': {
      const prop = findProperty(action.id);
      if (!OPTION_TYPES.has(prop.type)) fail('This property does not support options');
      if (!COLORS.includes(action.color)) fail('Invalid option color');
      const optionId = id(action.optionId);
      const entry = prop.options?.find((item) => item.id === optionId) ?? fail('Option not found');
      if (entry.color === action.color) return data;
      entry.color = action.color;
      break;
    }
    case 'property.relationDisplay': {
      const propertyId = id(action.id);
      const databaseId = id(action.databaseId);
      const old = data.schema.properties.find(({ id }) => id === propertyId);
      if (!old?.relation || old.relation.databaseId !== databaseId)
        throw new DatabaseRelationDisplayConflictError('The relation target changed. Reopen its display settings.');
      const displayPropertyIds = array(action.displayPropertyIds, 'relation display properties');
      const next = property({ ...old, relation: { ...old.relation, displayPropertyIds,
        ...(action.displayPropertyOrder !== undefined && { displayPropertyOrder: action.displayPropertyOrder }),
      } });
      if (JSON.stringify(next.relation) === JSON.stringify(old.relation)) return data;
      data.schema.properties[data.schema.properties.indexOf(old)] = next;
      break;
    }
    case 'property.update': {
      const old = findProperty(action.id),
        patch = object(action.patch, 'property patch');
      if (patch.id !== undefined && patch.id !== old.id) fail('Property identifiers are immutable');
      const next = property(
        { ...old, ...patch, id: old.id },
        { previous: old, seedStatus: old.type !== 'status' },
      );
      if (
        (old.type === 'title' && next.type !== 'title') ||
        (old.type !== 'title' && next.type === 'title')
      )
        fail('Title type is immutable');
      if (old.type === 'unique_id' && next.type !== 'unique_id') fail('ID type is immutable');
      if (next.button && patch.button !== undefined) validateButton(next.button);
      applyPropertyChange(data, old, next);
      break;
    }
    case 'property.delete': {
      id(action.id);
      const prop = data.schema.properties.find((entry) => entry.id === action.id);
      if (!prop) return data;
      if (prop.type === 'title') fail('The title property cannot be deleted');
      if (data.schema.properties.some((entry) => entry.rollup?.relationPropertyId === prop.id))
        fail('Remove dependent rollups first');
      data.schema.properties = data.schema.properties.filter((entry) => entry.id !== prop.id);
      data.dependencies = dependencySettingsForSchema(data.dependencies, data.schema.properties);
      for (const row of data.rows) delete row.cells[prop.id];
      for (const template of data.templates ?? []) delete template.cells[prop.id];
      for (const view of data.views) {
        removeChartScopeProperty(view, prop.id);
        if (view.conditionalColors)
          view.conditionalColors = view.conditionalColors.filter(({ condition }) => condition.propertyId !== prop.id);
        view.filters = pruneFilterExpressions(
          view.filters, (filter) => filter.propertyId !== prop.id || filter.statusTargets !== undefined,
        );
        view.sorts = view.sorts.filter((sort) => sort.propertyId !== prop.id);
        view.hiddenProperties = view.hiddenProperties.filter((key) => key !== prop.id);
        view.propertyOrder = view.propertyOrder.filter((key) => key !== prop.id);
        delete view.widths[prop.id];
        if (view.aggregations) delete view.aggregations[prop.id];
        if (view.compactCounts)
          view.compactCounts = view.compactCounts.filter((key) => key !== prop.id);
        if (view.wrappedProperties)
          view.wrappedProperties = view.wrappedProperties.filter((key) => key !== prop.id);
        if (view.frozenThrough === prop.id) delete view.frozenThrough;
        if (view.groupBy === prop.id) delete view.groupBy;
        if (view.subGroupBy === prop.id) delete view.subGroupBy;
        if (view.groupSettings?.propertyId === prop.id) delete view.groupSettings;
        if (view.subGroupSettings?.propertyId === prop.id) delete view.subGroupSettings;
        if (view.dateProperty === prop.id) delete view.dateProperty;
        if (view.timelineEndProperty === prop.id) delete view.timelineEndProperty;
        if (view.mapBy === prop.id) delete view.mapBy;
        if (view.timelineColumns)
          view.timelineColumns = view.timelineColumns.filter((column) => column.propertyId !== prop.id);
        if (view.chart?.categoryProperty === prop.id) delete view.chart.categoryProperty;
        if (view.chart?.seriesProperty === prop.id) delete view.chart.seriesProperty;
        if (view.chart?.valueProperty === prop.id) {
          delete view.chart.valueProperty;
          delete view.chart.aggregation;
        }
      }
      break;
    }
    case 'property.reorder': {
      const ids = unique(array(action.ids, 'property order').map(id), 'property order');
      if (ids.length !== data.schema.properties.length)
        fail('Property order must include every property');
      data.schema.properties = ids.map(findProperty);
      break;
    }
    case 'view.add': {
      const oldSubItemsEnabled = data.subItemsEnabled;
      const oldDependencies = data.dependencies;
      if (action.subItemsEnabled !== undefined) configureSubItems(action.subItemsEnabled);
      if (action.dependencies !== undefined) configureDependencies(action.dependencies);
      const input = object(action.view, 'view');
      const existing = data.views.find((view) => view.id === input.id);
      if (input.type === 'map' && !existing) ensureMapPlace(data, id(input.id), action.mapPlaceName);
      const entry = withDefaultSubItemFilter(view(input, data.schema.properties, new Set(data.rows.map((row) => row.id)), existing),
        existing ? existing.subItemsFilter === 'parents' : data.subItemsEnabled);
      if (entry.form && input.form === undefined && (existing?.form?.workspaceResponses || !existing))
        entry.form.workspaceResponses = true;
      if (existing) {
        if (JSON.stringify(existing) !== JSON.stringify(entry))
          fail('View already exists with a different definition');
        if (data.subItemsEnabled === oldSubItemsEnabled &&
            JSON.stringify(data.dependencies) === JSON.stringify(oldDependencies)) return data;
      } else {
        data.views.push(entry);
      }
      break;
    }
    case 'view.update': {
      if (action.subItemsEnabled !== undefined) configureSubItems(action.subItemsEnabled);
      if (action.dependencies !== undefined) configureDependencies(action.dependencies);
      const old = findView(action.id),
        patch = object(action.patch, 'view patch');
      if (action.expectedDashboard !== undefined) {
        const current = JSON.stringify(old.dashboard);
        if (old.type !== 'dashboard' || patch.dashboard === undefined ||
            (current !== JSON.stringify(dashboardRows(action.expectedDashboard)) &&
             current !== JSON.stringify(dashboardRows(patch.dashboard))))
          fail('The dashboard layout has changed. Reopen layout editing to continue.');
      }
      if (action.expectedDashboardFilters !== undefined) {
        const current = JSON.stringify(old.dashboardFilters ?? []);
        if (old.type !== 'dashboard' || patch.dashboardFilters === undefined ||
            (current !== JSON.stringify(dashboardFilters(action.expectedDashboardFilters)) &&
             current !== JSON.stringify(dashboardFilters(patch.dashboardFilters))))
          fail('The dashboard filters have changed. Refresh before saving.');
      }
      if (action.expectedViewPreferences !== undefined) {
        const expected = object(action.expectedViewPreferences, 'saved view preferences');
        for (const key of Object.keys(expected)) {
          if (key !== 'filters' && key !== 'filterMode' && key !== 'sorts') return fail('Invalid view preference');
          const current = JSON.stringify(old[key]);
          if (!Object.hasOwn(patch, key) || (current !== JSON.stringify(expected[key]) && current !== JSON.stringify(patch[key])))
            return fail('The saved view has changed. Reset your view preferences before saving.');
        }
      }
      if (patch.id !== undefined && patch.id !== old.id) fail('View identifiers are immutable');
      if (patch.type === 'map' && old.type !== 'map') ensureMapPlace(data, old.id, action.mapPlaceName);
      const formPropertyIds: string[] = [];
      const retyped = new Set<string>();
      if ((action.formProperties !== undefined || action.formPropertyEdits !== undefined) &&
          (old.type !== 'form' || (patch.type !== undefined && patch.type !== 'form') || !patch.form))
        fail('Connected properties require a form update');
      if (action.formProperties !== undefined) {
        for (const raw of array(action.formProperties, 'new question properties')) {
          const input = object(raw, 'question property');
          const propertyId = id(input.id);
          const type = input.type as DbPropertyType;
          const options = input.options !== undefined ? formChoices(input.options, propertyId, type) : undefined;
          const prop = property({ id: propertyId, type, name: input.name, options });
          if (prop.type === 'title' || !supportsDatabaseFormQuestion(prop.type)) fail('Unsupported form question property');
          const existing = data.schema.properties.find(({ id }) => id === prop.id);
          if (existing && JSON.stringify(existing) !== JSON.stringify(prop)) fail('Property already exists with a different definition');
          if (!existing) data.schema.properties.push(prop);
          formPropertyIds.push(prop.id);
        }
      }
      if (action.formPropertyEdits !== undefined) {
        for (const raw of array(action.formPropertyEdits, 'connected property changes')) {
          const input = object(raw, 'connected property change');
          const current = findProperty(id(input.id));
          const snapshot = current.type === input.typeAfter ? undefined :
            formHistory.find((entry) => entry.propertyId === current.id && entry.type === input.typeAfter);
          const next = editedFormProperty(current, input, snapshot);
          if (next.type !== current.type) {
            retyped.add(current.id);
            applyPropertyChange(data, current, next, { snapshot });
          } else data.schema.properties[data.schema.properties.indexOf(current)] = next;
          formPropertyIds.push(current.id);
        }
      }
      unique(formPropertyIds, 'changed question properties');
      if (retyped.size) for (const entry of data.views) {
        if (entry.form) entry.form = clearChangedFormConditions(entry.form, data.schema.properties, retyped) as DbFormView;
      }
      const updated = view(
        {
          ...old,
          ...patch,
          ...(patch.form === undefined ? {} : { form: clearChangedFormConditions(patch.form, data.schema.properties, retyped) }),
          id: old.id,
          ...(patch.chart !== undefined && { chart: { ...old.chart, ...object(patch.chart, 'chart') } }),
        },
        data.schema.properties,
        new Set(data.rows.map((row) => row.id)),
        old,
      );
      if (formPropertyIds.some((id) => !updated.form?.questions.some(({ propertyId }) => propertyId === id)))
        fail('Changed properties must be linked to a form question');
      data.views[data.views.indexOf(old)] = withDefaultSubItemFilter(updated, data.subItemsEnabled && !supportsNestedSubItems(old.type));
      break;
    }
    case 'view.duplicate': {
      const source = findView(action.id);
      const newId = id(action.newId);
      if (newId === source.id) fail('Use a different view identifier');
      const defaultName = source.type === 'form' ? `${source.name.slice(0, 96)} (1)` : source.name;
      const copy = view(
        { ...source, id: newId, name: action.name === undefined ? defaultName : action.name },
        data.schema.properties,
        new Set(data.rows.map((row) => row.id)),
        source,
      );
      const existing = data.views.find((entry) => entry.id === newId);
      if (existing) {
        if (JSON.stringify(existing) === JSON.stringify(copy)) return data;
        fail('View already exists with a different definition');
      }
      if (source.type === 'form') data.views.push(copy);
      else data.views.splice(data.views.indexOf(source) + 1, 0, copy);
      break;
    }
    case 'view.move': {
      const source = findView(action.id);
      const before = action.beforeId === null ? null : findView(action.beforeId);
      const index = data.views.indexOf(source);
      if (before === source || (data.views[index + 1] ?? null) === before) return data;
      data.views.splice(index, 1);
      data.views.splice(before ? data.views.indexOf(before) : data.views.length, 0, source);
      break;
    }
    case 'view.chart.group.visibility': {
      const target = findView(action.id);
      const axis = action.axis;
      const config = target.chart ?? {};
      if (target.type !== 'chart' || config.kind === 'number' ||
          (axis !== 'category' && axis !== 'series') || (axis === 'series' && config.kind === 'donut'))
        fail('Invalid chart axis');
      const properties = data.schema.properties;
      const chartProperty = properties.find((property) => property.id === config[`${axis}Property`])
        ?? (axis === 'category' ? defaultChartCategory(properties) : undefined)
        ?? fail('Chart axis changed');
      if (chartProperty.id !== id(action.propertyId)) fail('Chart axis changed');
      const dateBucket = chartDateBucket(chartProperty, config.dateBucket);
      if (action.dateBucket !== dateBucket || typeof action.hidden !== 'boolean') fail('Chart axis changed');
      const key = chartGroupKey(action.key, dateBucket);
      const field = axis === 'category' ? 'hiddenCategories' : 'hiddenSeries';
      const old = config[field];
      const keys = new Set(old?.propertyId === chartProperty.id && old.dateBucket === dateBucket ? old.keys : []);
      const changed = action.hidden ? !keys.has(key) : keys.has(key);
      if (!changed) return data;
      if (action.hidden) keys.add(key);
      else keys.delete(key);
      target.chart = { ...config, [field]: chartGroupScope({
        propertyId: chartProperty.id, dateBucket, keys: [...keys],
      }, properties, axis) };
      break;
    }
    case 'view.conditionalColor': {
      const target = findView(action.id);
      const updated = applyDatabaseConditionalColorOperation(target, data, action.operation);
      if (updated === target) return data;
      data.views[data.views.indexOf(target)] = updated;
      break;
    }
    case 'view.row.parentMove': {
      const target = findView(action.id);
      if (target.type !== 'table' || !data.subItemsEnabled) fail('A table with sub-items is required');
      if (data.revision !== action.expectedRevision)
        throw new DatabaseTableRowGroupMoveConflictError('The database changed. Refresh before moving the rows.');
      const rowIds = normalizeBulkDatabaseRowIds(action.rowIds), selected = new Set(rowIds);
      const parent = action.parentRowId === null ? undefined : findRow(action.parentRowId);
      const before = action.beforeId === null ? undefined : findRow(action.beforeId);
      if (before && (before.parentRowId !== parent?.id || selected.has(before.id))) fail('Invalid row placement');
      const byId = new Map(data.rows.map((row) => [row.id, row]));
      for (let ancestor = parent; ancestor; ancestor = ancestor.parentRowId ? byId.get(ancestor.parentRowId) : undefined)
        if (selected.has(ancestor.id)) fail('A row cannot become its own descendant');
      let changed = false;
      for (const rowId of rowIds) {
        const row = byId.get(rowId) ?? fail('Row not found');
        if (row.parentRowId === parent?.id) continue;
        if (parent) row.parentRowId = parent.id;
        else delete row.parentRowId;
        row.updatedAt = stamp;
        if (actorId) row.updatedBy = actorId;
        changed = true;
      }
      if (!target.sorts.length) {
        const order = [...new Set([...(target.rowOrder ?? []), ...byId.keys()])];
        const stationary = order.filter((key) => !selected.has(key));
        stationary.splice(before ? stationary.indexOf(before.id) : stationary.length, 0, ...rowIds);
        const onlySiblings = (key: string) => byId.get(key)?.parentRowId === parent?.id;
        const previousOrder = changed ? order : order.filter(onlySiblings);
        const nextOrder = changed ? stationary : stationary.filter(onlySiblings);
        if (!nextOrder.every((key, index) => key === previousOrder[index])) {
          target.rowOrder = stationary;
          changed = true;
        }
      }
      if (!changed) return data;
      break;
    }
    case 'view.row.order': {
      const target = findView(action.id);
      if (target.type !== 'table') fail('Table view required');
      if (action.expectedRevision !== undefined && data.revision !== action.expectedRevision)
        throw new DatabaseTableRowGroupMoveConflictError('The database changed. Refresh before reordering rows.');
      if (JSON.stringify(action.expectedSorts) !== JSON.stringify(target.sorts))
        throw new DatabaseTableRowGroupMoveConflictError('The view sort changed. Refresh before reordering rows.');
      const order = normalizeBulkDatabaseRowIds(action.rowOrder);
      const available = new Set(data.rows.map(({ id }) => id));
      if (order.some((key) => !available.has(key))) fail('Row not found');
      if (!target.sorts.length && JSON.stringify(target.rowOrder) === JSON.stringify(order)) return data;
      target.rowOrder = order;
      target.sorts = [];
      break;
    }
    case 'view.row.move':
    case 'view.row.groupMove':
    case 'view.row.boardMove': {
      const target = findView(action.id);
      if (action.type !== 'view.row.move' && data.revision !== action.expectedRevision)
        throw new DatabaseTableRowGroupMoveConflictError('The database changed. Refresh before moving the rows.');
      const rowIds = action.type === 'view.row.boardMove' || (action.type === 'view.row.move' && action.rowIds === undefined)
        ? [findRow(action.rowId).id]
        : normalizeBulkDatabaseRowIds(action.rowIds);
      if (target.sorts.length) fail('Clear the view sort before reordering rows');
      if (action.type === 'view.row.boardMove' && target.type !== 'board') fail('Board view required');
      const selected = new Set(rowIds);
      const before = action.beforeId === null ? null : findRow(action.beforeId).id;
      const order = [...new Set([...(target.rowOrder ?? []), ...data.rows.map((entry) => entry.id)])];
      const priorOrder = order.filter((key) => selected.has(key));
      if (priorOrder.length !== selected.size) fail('Row not found');
      if (before !== null && selected.has(before)) return data;
      const stationary = order.filter((key) => !selected.has(key));
      const to = before === null ? stationary.length : stationary.indexOf(before);
      stationary.splice(to, 0, ...(action.type === 'view.row.groupMove' ? rowIds : priorOrder));
      let cellsChanged = false;
      if (action.type === 'view.row.groupMove') {
        if (target.type !== 'table' || getGroupProperty(data, target)?.id !== action.propertyId)
          fail('The grouping property has changed');
        const updates = array(action.updates, 'grouped row updates').map((entry) => object(entry, 'grouped row update'));
        if (!updates.length || updates.length >= selected.size) fail('Invalid number of grouped row updates');
        const rowsById = new Map(data.rows.map((row) => [row.id, row]));
        const ids = unique(updates.map((entry) => id(entry.id)), 'grouped row updates');
        const edits = updates.map((entry, index) => {
          const row = rowsById.get(ids[index]!);
          if (!row || !selected.has(row.id)) return fail('Row is outside the selection');
          return { row, cells: normalizeCellEdits({ [action.propertyId]: entry.value }, 'replace') };
        });
        cellsChanged = applyRowEdits(edits, 'replace');
      }
      if (action.type === 'view.row.boardMove') {
        const groupId = getGroupProperty(data, target)?.id;
        const subgroupId = getGroupProperty(data, target, 'subgroup')?.id;
        const cells = normalizeCellEdits(action.cells, 'replace');
        if (!cells.length || cells.some(([key]) => key !== groupId && key !== subgroupId))
          fail('The board grouping properties have changed');
        cellsChanged = applyRowEdits([{ row: findRow(rowIds[0]!), cells }], 'replace');
      }
      const orderChanged = !stationary.every((key, index) => key === order[index]);
      if (!orderChanged && !cellsChanged) return data;
      if (orderChanged) target.rowOrder = stationary;
      break;
    }
    case 'view.timeline.column.move':
    case 'view.timeline.column.aggregate': {
      const target = findView(action.id);
      if (target.type !== 'timeline') fail('Timeline view required');
      const property = findProperty(action.propertyId);
      const columns = timelineColumns(data.schema.properties, target.timelineColumns);
      const column = columns.find((entry) => entry.propertyId === property.id && entry.visible)
        ?? fail('Timeline column not found');
      if (action.type === 'view.timeline.column.move') {
        const anchor = columns.find((entry) => entry.propertyId === id(action.targetId) && entry.visible)
          ?? fail('Timeline column not found');
        if (action.side !== 'before' && action.side !== 'after') fail('Invalid column placement');
        if (anchor === column) return data;
        const from = columns.indexOf(column);
        const to = columns.indexOf(anchor) + (action.side === 'after' ? 1 : 0);
        if (from === to || from + 1 === to) return data;
        columns.splice(from, 1);
        columns.splice(to > from ? to - 1 : to, 0, column);
      } else {
        if (action.aggregation !== '' && !VIEW_AGGREGATIONS.includes(action.aggregation))
          fail('Invalid aggregation');
        if ((column.aggregation ?? '') === action.aggregation) return data;
        if (action.aggregation === '') delete column.aggregation;
        else column.aggregation = action.aggregation;
      }
      target.timelineColumns = columns;
      break;
    }
    case 'view.column.resize': {
      const target = data.views.find((view) => view.id === id(action.id)) ?? fail('View not found');
      const prop = findProperty(action.propertyId);
      if (
        typeof action.width !== 'number' ||
        !Number.isFinite(action.width) ||
        action.width < 60 ||
        action.width > 1600
      )
        fail('Invalid column width');
      if (target.widths[prop.id] === action.width) return data;
      target.widths[prop.id] = action.width;
      break;
    }
    case 'view.delete': {
      id(action.id);
      if (!data.views.some((view) => view.id === action.id)) return data;
      const remaining = data.views.filter((view) => view.id !== action.id);
      const nextDefault = remaining.find(({ id }) => !data.retainedSourceViewIds?.includes(id)) ??
        fail('At least one view is required');
      data.views = remaining;
      if (data.defaultViewId === action.id) data.defaultViewId = nextDefault.id;
      break;
    }
    default:
      fail('Unsupported database mutation');
  }
  if (!databaseRelationLimitsAllowChanges(raw, data)) fail('A relation is limited to one page');
  data.revision++;
  return normalizeDatabase(data);
}
