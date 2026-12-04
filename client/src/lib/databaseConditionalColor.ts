import type { DbColor, DbData, DbProperty, DbRow, DbValue, DbView } from '../../../worker/src/lib/database-types';
import {
  conditionalColorConditionReady,
  databaseConditionalColorRuleAllowed,
  supportsDatabaseConditionalColor,
  usesDatabaseOptionColors,
} from '../../../worker/src/lib/database-conditional-colors';
import { DATABASE_DATE_TYPES, splitDatabaseDate } from '../../../worker/src/lib/database-date';
import { matchesDatabaseFilter, rowValue } from './databaseView';

type RowConditionalColors = {
  row?: DbColor;
  properties: ReadonlyMap<string, DbColor | undefined>;
};

export type DatabaseConditionalColorLookup = (row: DbRow) => RowConditionalColors | undefined;

function optionColor(property: DbProperty, value: DbValue): DbColor | undefined {
  if (!usesDatabaseOptionColors(property)) return undefined;
  for (const selected of Array.isArray(value) ? value : [value]) {
    const option = property.options?.find(({ id }) => id === selected);
    if (option) return option.color;
  }
  return undefined;
}

export function databaseConditionalColorLookup(data: DbData, view: DbView): DatabaseConditionalColorLookup | undefined {
  if (!supportsDatabaseConditionalColor(view.type) || !view.conditionalColors?.length) return undefined;
  const properties = new Map(data.schema.properties.map((property) => [property.id, property]));
  const rules = view.conditionalColors.flatMap((rule) => {
    const property = properties.get(rule.condition.propertyId);
    if (!property || !databaseConditionalColorRuleAllowed(view.type, property, rule) ||
        !conditionalColorConditionReady(rule.condition)) return [];
    const { operator, value } = rule.condition;
    const dateOnly = DATABASE_DATE_TYPES.some((type) => type === property.type) &&
      (operator === 'equals' || operator === 'not_equals') &&
      typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
    return [{ rule, property, dateOnly }];
  });
  if (!rules.length) return undefined;

  const cache = new WeakMap<DbRow, RowConditionalColors | undefined>();
  return (row) => {
    if (cache.has(row)) return cache.get(row);
    const cellColors = new Map<string, DbColor | undefined>();
    let rowColor: DbColor | undefined;
    for (const { rule, property, dateOnly } of rules) {
      const cellOnly = view.type === 'table' && rule.applyTo === 'property';
      if (cellOnly && cellColors.has(property.id)) continue;
      const value = rowValue(data, row, property);
      const comparable = dateOnly ? splitDatabaseDate(value)[0].slice(0, 10) || null : value;
      if (!matchesDatabaseFilter(data, property, comparable, rule.condition)) continue;
      const color = rule.color === 'property' ? optionColor(property, value) :
        rule.color === 'default' ? undefined : rule.color;
      // A matched rule without an option color still takes priority over later rules.
      if (cellOnly) cellColors.set(property.id, color);
      else {
        rowColor = color;
        break;
      }
    }
    const colors = rowColor || cellColors.size ? { row: rowColor, properties: cellColors } : undefined;
    cache.set(row, colors);
    return colors;
  };
}
