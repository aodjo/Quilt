import type {
  DbColor, DbFilter, DbOption, DbProperty, DbStatusCategory, DbStatusFilterTarget, DbValue,
} from './database-types';

export const DATABASE_STATUS_CATEGORIES = ['todo', 'inProgress', 'complete'] as const;
export const MAX_DATABASE_STATUS_FILTER_TARGETS = 200 + DATABASE_STATUS_CATEGORIES.length;
export const DEFAULT_NEW_STATUS_OPTION_ID = 'status_todo';

export function databaseStatusValue(property: DbProperty, stored: DbValue | undefined): DbValue {
  return stored ?? (property.type === 'status' ? property.statusDefaultOptionId ?? null : null);
}

export function isDatabaseStatusCategory(value: unknown): value is DbStatusCategory {
  return DATABASE_STATUS_CATEGORIES.some((category) => category === value);
}

const progressingLabels = new Set(['in progress', 'in-progress', 'doing', '진행 중', '진행중']);
const completedLabels = new Set(['done', 'complete', 'completed', '완료', '완료됨']);

export function statusCategoryForOption(option: Pick<DbOption, 'name' | 'statusCategory'>): DbStatusCategory {
  if (isDatabaseStatusCategory(option.statusCategory)) return option.statusCategory;
  const label = option.name.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  if (progressingLabels.has(label)) return 'inProgress';
  if (completedLabels.has(label)) return 'complete';
  return 'todo';
}

export function defaultStatusOption(property: DbProperty, category: DbStatusCategory): DbOption | undefined {
  return property.type === 'status'
    ? property.options?.find((option) => statusCategoryForOption(option) === category)
    : undefined;
}

export function databaseStatusCheckboxState(property: DbProperty, value: DbValue): boolean | 'mixed' {
  const option = property.type === 'status' && typeof value === 'string'
    ? property.options?.find(({ id }) => id === value)
    : undefined;
  if (!option) return false;
  const category = statusCategoryForOption(option);
  return category === 'complete' ? true : category === 'inProgress' ? 'mixed' : false;
}

export function nextDatabaseStatusCheckboxValue(property: DbProperty, value: DbValue): string | undefined {
  const target = databaseStatusCheckboxState(property, value) === true ? 'todo' : 'complete';
  return defaultStatusOption(property, target)?.id;
}

export function hasDatabaseStatusFilterTarget(
  property: DbProperty | undefined,
  target: DbStatusFilterTarget,
): boolean {
  if (property?.type !== 'status') return false;
  if (target.type === 'category') return isDatabaseStatusCategory(target.value);
  return target.type === 'option' && !!property.options?.some(({ id }) => id === target.value);
}

export function databaseStatusFilterMatch(
  property: DbProperty,
  actual: DbValue,
  filter: DbFilter,
): boolean | undefined {
  if (filter.statusTargets === undefined) return undefined;
  if (property.type !== 'status' || (filter.operator !== 'equals' && filter.operator !== 'not_equals'))
    return false;
  const option = property.options?.find(({ id }) => id === actual);
  if (!option && actual !== null && actual !== '') return false;
  const category = option && statusCategoryForOption(option);
  const targets = filter.statusTargets;
  const match = targets.some((target) =>
    target.type === 'category' ? category === target.value : option?.id === target.value,
  );
  if (filter.operator === 'equals') return match;
  if (match || !targets.length) return false;
  // Do not widen a saved exclusion when a schema edit removes an option.
  const optionIds = new Set(property.options?.map(({ id }) => id));
  return targets.every((target) =>
    target.type === 'category' ? isDatabaseStatusCategory(target.value) : optionIds.has(target.value),
  );
}

const defaultOptions: Record<DbStatusCategory, { id: string; en: string; ko: string; color: DbColor }> = {
  todo: { id: DEFAULT_NEW_STATUS_OPTION_ID, en: 'Not started', ko: '시작 전', color: 'gray' },
  inProgress: { id: 'status_in_progress', en: 'In progress', ko: '진행 중', color: 'blue' },
  complete: { id: 'status_complete', en: 'Done', ko: '완료', color: 'green' },
};

export function defaultStatusOptions(locale = 'en'): Array<DbOption & { statusCategory: DbStatusCategory }> {
  const language = locale.toLowerCase().split('-')[0] === 'ko' ? 'ko' : 'en';
  return DATABASE_STATUS_CATEGORIES.map((statusCategory) => {
    const option = defaultOptions[statusCategory];
    return { id: option.id, name: option[language], color: option.color, statusCategory };
  });
}
