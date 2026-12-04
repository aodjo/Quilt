import { filterUsesValue } from './database-filters';
import { databaseDateFilterPropertyAllowed, isTypedDatabaseDateFilter } from './database-date-filter';
import { hasDatabaseStatusFilterTarget } from './database-status';
import type { DbConditionalColorRule, DbData, DbFilter, DbProperty, DbPropertyType, DbView } from './database-types';

export const DATABASE_CONDITIONAL_COLORS = [
  'default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red',
] as const;

const SUPPORTED_PROPERTIES = new Set<DbPropertyType>([
  'title', 'text', 'person', 'checkbox', 'select', 'multi_select', 'status', 'number', 'date',
  'created_by', 'created_time', 'last_edited_by', 'last_edited_time', 'relation', 'rollup', 'formula',
]);

export function supportsDatabaseConditionalColor(type: DbView['type']) {
  return type === 'table' || type === 'board' || type === 'gallery' || type === 'list' ||
    type === 'timeline' || type === 'calendar';
}

export function conditionalColorPropertyAllowed(property: DbProperty) {
  return SUPPORTED_PROPERTIES.has(property.type);
}

export function usesDatabaseOptionColors(property: DbProperty) {
  return property.type === 'select' || property.type === 'multi_select' || property.type === 'status';
}

export function conditionalColorUsesPeople(property: DbProperty) {
  return property.type === 'person' || property.type === 'created_by' || property.type === 'last_edited_by';
}

export function conditionalColorConditionReady(condition: DbFilter) {
  if (!filterUsesValue(condition.operator)) return true;
  if (condition.operator === 'is_between') return !!(condition.dateRange?.start || condition.dateRange?.end);
  if (condition.operator === 'is_relative') return !!condition.relativeDate && condition.relativeDate.kind !== 'point';
  if (condition.relativeDate?.kind === 'point') return true;
  if (condition.statusTargets) return condition.statusTargets.length > 0;
  const value = condition.value;
  return value !== undefined && value !== null && value !== '' && (!Array.isArray(value) || value.length > 0);
}

export function conditionalColorConditionAllowed(property: DbProperty, condition: DbFilter) {
  if (isTypedDatabaseDateFilter(condition) && !databaseDateFilterPropertyAllowed(property)) return false;
  if (condition.statusTargets) {
    return property.type === 'status' && condition.statusTargets.length > 0 &&
      condition.statusTargets.every((target) => hasDatabaseStatusFilterTarget(property, target));
  }
  if (!filterUsesValue(condition.operator) || !conditionalColorConditionReady(condition)) return true;
  const value = condition.value;
  if (usesDatabaseOptionColors(property) &&
      (condition.operator === 'equals' || condition.operator === 'not_equals')) {
    return typeof value === 'string' && !!property.options?.some(({ id, name }) => id === value || name === value);
  }
  return true;
}

export function databaseConditionalColorRuleAllowed(
  type: DbView['type'], property: DbProperty | undefined, rule: DbConditionalColorRule,
) {
  return !!property && supportsDatabaseConditionalColor(type) && conditionalColorPropertyAllowed(property) &&
    (rule.applyTo === 'row' || (rule.applyTo === 'property' && type === 'table')) &&
    (rule.color === 'property'
      ? usesDatabaseOptionColors(property) && rule.condition.operator !== 'is_empty'
      : DATABASE_CONDITIONAL_COLORS.includes(rule.color)) &&
    conditionalColorConditionAllowed(property, rule.condition);
}

export function pruneViewConditionalColors(
  view: DbView, properties: readonly DbProperty[],
  canSee?: (rule: DbConditionalColorRule, property: DbProperty) => boolean,
): DbView {
  const rules = view.conditionalColors;
  if (rules === undefined) return view;
  const schema = new Map(properties.map((property) => [property.id, property]));
  const kept = Array.isArray(rules) ? rules.filter((rule) => {
    const property = rule?.condition && schema.get(rule.condition.propertyId);
    return !!property && databaseConditionalColorRuleAllowed(view.type, property, rule) &&
      (!canSee || canSee(rule, property));
  }) : [];
  if (kept.length && kept.length === rules.length) return view;
  const copy = { ...view };
  if (kept.length) copy.conditionalColors = kept;
  else delete copy.conditionalColors;
  return copy;
}

/** Only expose identity operands that belong to the recipient's explicit access scope. */
export function projectDatabaseConditionalColors(data: DbData, scope: {
  relatedRows?: NonNullable<DbData['relationOptions']>;
  people?: ReadonlySet<string>;
} = {}): DbData {
  if (!Array.isArray(data.views) || !Array.isArray(data.schema?.properties) ||
      !data.views.some((view) => view?.conditionalColors !== undefined)) return data;
  const related = new Map(Object.entries(scope.relatedRows ?? {}).map(([id, rows]) =>
    [id, new Set(rows.map((row) => row.id))]));
  const views = data.views.map((view) => !view ? view : pruneViewConditionalColors(view, data.schema.properties, ({ condition }, property) => {
    const allowed = property.type === 'relation' ? related.get(property.id)
      : conditionalColorUsesPeople(property) ? scope.people : undefined;
    if (property.type !== 'relation' && !conditionalColorUsesPeople(property)) return true;
    if (!allowed) return false;
    if (!conditionalColorConditionReady(condition) || !filterUsesValue(condition.operator)) return true;
    return typeof condition.value === 'string' && allowed.has(condition.value);
  }));
  return views.every((view, index) => view === data.views[index]) ? data : { ...data, views };
}
