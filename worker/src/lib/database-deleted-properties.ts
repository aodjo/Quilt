import { databaseRowPropertyOrder, normalizeDatabase } from './database';
import {
  MAX_ROW_PINNED_PROPERTIES,
  type DbData,
  type DbProperty,
  type DbTimelineColumn,
  type DbValue,
  type DbView,
} from './database-types';

interface ArchivedPropertyView {
  id: string;
  order: string[];
  hidden: boolean;
  width?: number;
  wrapped: boolean;
  compact: boolean;
  aggregation?: NonNullable<DbView['aggregations']>[string];
  status?: 'checkbox';
  timeline?: { order: string[]; column: DbTimelineColumn };
}

export interface ArchivedDatabaseProperty {
  property: DbProperty;
  reciprocalArchive?: { databaseCreatedAt: number; deletionId: string };
  schemaOrder: string[];
  rows: Array<{ id: string; createdAt: string; pageId?: string; value: DbValue }>;
  templates: Array<{ id: string; value: DbValue }>;
  views: ArchivedPropertyView[];
  rowPage: {
    order?: string[];
    visibility?: NonNullable<DbData['rowPropertyVisibility']>[string];
    pinnedOrder?: string[];
    section?: { id: string; order: string[] };
    module?: { order: string[]; area: 'main' | 'details' };
  };
}

export function archiveDatabaseProperty(data: DbData, property: DbProperty): ArchivedDatabaseProperty {
  const { id } = property;
  const section = data.rowPropertySections?.find(({ propertyIds }) => propertyIds.includes(id));
  const modules = data.rowPropertyModules ?? [];
  const module = modules.find(({ propertyId }) => propertyId === id);
  return {
    property,
    schemaOrder: data.schema.properties.map((property) => property.id),
    rows: data.rows.flatMap((row) => Object.hasOwn(row.cells, id) ? [{
      id: row.id, createdAt: row.createdAt, pageId: row.pageId, value: row.cells[id]!,
    }] : []),
    templates: (data.templates ?? []).flatMap((template) => Object.hasOwn(template.cells, id)
      ? [{ id: template.id, value: template.cells[id]! }] : []),
    views: data.views.map((view) => {
      const column = view.timelineColumns?.find(({ propertyId }) => propertyId === id);
      return {
        id: view.id,
        order: view.propertyOrder,
        hidden: view.hiddenProperties.includes(id),
        width: view.widths[id],
        wrapped: !!view.wrappedProperties?.includes(id),
        compact: !!view.compactCounts?.includes(id),
        aggregation: view.aggregations?.[id],
        status: view.statusDisplay?.[id],
        timeline: column && { column, order: view.timelineColumns!.map(({ propertyId }) => propertyId) },
      };
    }),
    rowPage: {
      order: data.rowPropertyOrder,
      visibility: data.rowPropertyVisibility?.[id],
      pinnedOrder: data.rowPinnedProperties?.includes(id) ? data.rowPinnedProperties : undefined,
      section: section && { id: section.id, order: section.propertyIds },
      module: module && { area: module.area, order: modules.map(({ propertyId }) => propertyId) },
    },
  };
}

function reinsert<T>(items: T[], value: T, previous: string[], itemId: (value: T) => string): T[] {
  const formerIndex = previous.indexOf(itemId(value));
  if (formerIndex < 0) return [...items, value];
  const positions = new Map(items.map((item, index) => [itemId(item), index]));
  for (let index = formerIndex + 1; index < previous.length; index++) {
    const next = positions.get(previous[index]!);
    if (next !== undefined) return [...items.slice(0, next), value, ...items.slice(next)];
  }
  for (let index = formerIndex - 1; index >= 0; index--) {
    const prior = positions.get(previous[index]!);
    if (prior !== undefined) return [...items.slice(0, prior + 1), value, ...items.slice(prior + 1)];
  }
  return [...items.slice(0, formerIndex), value, ...items.slice(formerIndex)];
}

const keepId = (id: string) => id;

export function restoreDatabaseProperty(data: DbData, archive: ArchivedDatabaseProperty): DbData {
  const { property, schemaOrder, rowPage } = archive;
  const { id } = property;
  const cells = new Map(archive.rows.map((entry) => [entry.id, entry]));
  const templateCells = new Map(archive.templates.map((entry) => [entry.id, entry.value]));
  const views = new Map(archive.views.map((entry) => [entry.id, entry]));
  const next: DbData = {
    ...data,
    revision: data.revision + 1,
    schema: {
      properties: reinsert(data.schema.properties, property, schemaOrder, ({ id }) => id),
    },
    rows: data.rows.map((row) => {
      const saved = cells.get(row.id);
      return saved && saved.createdAt === row.createdAt && (!saved.pageId || saved.pageId === row.pageId)
        ? { ...row, cells: { ...row.cells, [id]: saved.value } }
        : row;
    }),
    templates: data.templates?.map((template) => templateCells.has(template.id)
      ? { ...template, cells: { ...template.cells, [id]: templateCells.get(template.id)! } }
      : template),
    views: data.views.map((view) => {
      const saved = views.get(view.id);
      if (!saved) return view;
      return {
        ...view,
        propertyOrder: reinsert(view.propertyOrder, id, saved.order, keepId),
        ...(saved.hidden && { hiddenProperties: [...view.hiddenProperties, id] }),
        ...(saved.width !== undefined && { widths: { ...view.widths, [id]: saved.width } }),
        ...(saved.wrapped && { wrappedProperties: [...(view.wrappedProperties ?? []), id] }),
        ...(saved.compact && { compactCounts: [...(view.compactCounts ?? []), id] }),
        ...(saved.aggregation && { aggregations: { ...view.aggregations, [id]: saved.aggregation } }),
        ...(saved.status && { statusDisplay: { ...view.statusDisplay, [id]: saved.status } }),
        ...(view.type === 'timeline' && saved.timeline && {
          timelineColumns: reinsert(
            view.timelineColumns ?? [], saved.timeline.column, saved.timeline.order, ({ propertyId }) => propertyId,
          ),
        }),
      };
    }),
  };
  if (rowPage.order || data.rowPropertyOrder)
    next.rowPropertyOrder = reinsert(databaseRowPropertyOrder(data), id, rowPage.order ?? schemaOrder, keepId);
  if (rowPage.visibility)
    next.rowPropertyVisibility = { ...data.rowPropertyVisibility, [id]: rowPage.visibility };
  const pins = data.rowPinnedProperties ?? [];
  if (rowPage.pinnedOrder && pins.length < MAX_ROW_PINNED_PROPERTIES)
    next.rowPinnedProperties = reinsert(pins, id, rowPage.pinnedOrder, keepId);
  if (rowPage.module)
    next.rowPropertyModules = reinsert(
      data.rowPropertyModules ?? [], { propertyId: id, area: rowPage.module.area }, rowPage.module.order,
      ({ propertyId }) => propertyId,
    );
  if (rowPage.section) {
    const { id: sectionId, order } = rowPage.section;
    next.rowPropertySections = data.rowPropertySections?.map((section) => section.id === sectionId
      ? { ...section, propertyIds: reinsert(section.propertyIds, id, order, keepId) } : section);
  }
  return normalizeDatabase(next);
}
