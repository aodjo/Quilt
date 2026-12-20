import type { DbProperty, DbTimelineColumn } from './database-types';

export function timelineColumnWidth(
  column: DbTimelineColumn,
  propertyType: DbProperty['type'],
): number {
  return column.width ?? (propertyType === 'title' ? 168 : 150);
}

export function timelineColumns(
  properties: DbProperty[],
  saved?: DbTimelineColumn[],
): DbTimelineColumn[] {
  const known = new Set(saved?.map((column) => column.propertyId));
  return [
    ...(saved ?? []),
    ...properties
      .filter((property) => !known.has(property.id))
      .map((property) => ({
        propertyId: property.id,
        visible: !saved && property.type === 'title',
      })),
  ];
}
