import type { DbFilter, DbFilterExpression, DbFilterGroup, DbFilterMode } from './database-types';

export function isFilterGroup(expression: DbFilterExpression): expression is DbFilterGroup {
  return 'type' in expression && expression.type === 'group';
}

export function filterUsesValue(operator: DbFilter['operator']) {
  return !['is_empty', 'is_not_empty', 'is_checked', 'is_unchecked'].includes(operator);
}

export function filterConditions(expressions: DbFilterExpression[]): DbFilter[] {
  return expressions.flatMap((expression) =>
    isFilterGroup(expression) ? filterConditions(expression.filters) : [expression],
  );
}

export function countFilterExpressions(expressions: DbFilterExpression[]): number {
  return expressions.reduce(
    (total, expression) =>
      total + 1 + (isFilterGroup(expression) ? countFilterExpressions(expression.filters) : 0),
    0,
  );
}

/** Remove empty groups along with their removed conditions. */
export function pruneFilterExpressions(
  expressions: DbFilterExpression[],
  keep: (filter: DbFilter) => boolean,
): DbFilterExpression[] {
  return expressions.flatMap<DbFilterExpression>((expression) => {
    if (!isFilterGroup(expression)) return keep(expression) ? [expression] : [];
    const filters = pruneFilterExpressions(expression.filters, keep);
    return filters.length ? [{ ...expression, filters }] : [];
  });
}

export function compileFilterExpressions<T>(
  expressions: DbFilterExpression[],
  mode: DbFilterMode,
  test: (value: T, filter: DbFilter) => boolean,
): ((value: T) => boolean) | undefined {
  const predicates = expressions.flatMap((expression) => {
    if (!isFilterGroup(expression)) return [(value: T) => test(value, expression)];
    const predicate = compileFilterExpressions(expression.filters, expression.mode, test);
    return predicate ? [predicate] : [];
  });
  if (!predicates.length) return undefined;
  return mode === 'or'
    ? (value) => predicates.some((predicate) => predicate(value))
    : (value) => predicates.every((predicate) => predicate(value));
}
