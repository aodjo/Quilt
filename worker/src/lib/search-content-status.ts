export const searchContentStatuses = ['active', 'all', 'archived'] as const;
export type SearchContentStatus = (typeof searchContentStatuses)[number];

export function parseSearchContentStatus(value: unknown): SearchContentStatus | undefined {
  return searchContentStatuses.find((status) => status === value);
}
