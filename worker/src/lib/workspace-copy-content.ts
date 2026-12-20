import type { Block, InlineContent } from '../../../client/src/lib/editor/block-types';
import { isParseError, parseContent } from '../../../client/src/lib/editor/serialization';
import { chartValueKey } from './database-chart';
import { filterUsesValue, isFilterGroup } from './database-filters';
import { withoutDatabaseFormSharing } from './database-form';
import { decodeDatabaseGroupKey } from './database-grouping';
import { isLinkedViewId, linkedViewForCurrentSchema } from './database-linked';
import { dependencySettingsForSchema, normalizeDatabase } from './database';
import { copyDatabaseRelation } from './database-relation-copy';
import type {
  DbChartGroupScope,
  DbDashboardFilter,
  DbData,
  DbFilter,
  DbFilterExpression,
  DbGroupSettings,
  DbProperty,
  DbRow,
  DbValue,
  DbView,
} from './database-types';
import { flattenDocumentBlocks, isDocumentBlockId, isSafeDocumentLink } from './document-blocks';
import { UPLOAD_IMAGE_PATH } from './upload-format';

/** Only references known to be part of the authorized copy may cross the workspace boundary. */
export interface WorkspaceCopyContentMaps {
  pageIds: ReadonlyMap<string, string>;
  rowIds: ReadonlyMap<string, ReadonlyMap<string, string>>;
  linkedViewIds: ReadonlyMap<string, string>;
  /** Raw name, including extension but excluding the /uploads/ prefix. */
  assetIds: ReadonlyMap<string, string>;
  userIds?: ReadonlySet<string>;
  sourceDatabases?: ReadonlyMap<string, DbData>;
  /** Used to recognize authored absolute links to this Quilt instance. */
  origin?: string;
}

function localUrl(value: string, maps: WorkspaceCopyContentMaps): URL | undefined {
  if (value.startsWith('/')) return new URL(value, 'https://quilt.invalid');
  if (/^https?:\/\//i.test(value)) {
    const url = new URL(value);
    if (url.origin === maps.origin) return url;
  }
  return undefined;
}

export function copyWorkspaceAssetUrl(
  url: string,
  maps: WorkspaceCopyContentMaps,
): string | undefined {
  if (!isSafeDocumentLink(url)) return undefined;
  try {
    const local = localUrl(url, maps);
    if (!local) return /^https?:\/\//i.test(url) ? url : undefined;
    if (!UPLOAD_IMAGE_PATH.test(local.pathname)) return undefined;
    const copied = maps.assetIds.get(local.pathname.slice('/uploads/'.length));
    const path = copied && `/uploads/${copied}`;
    return path && UPLOAD_IMAGE_PATH.test(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

function copyLink(value: string, maps: WorkspaceCopyContentMaps): string | undefined {
  if (!isSafeDocumentLink(value)) return undefined;
  if (value.startsWith('#')) return isDocumentBlockId(value.slice(1)) ? value : undefined;
  try {
    const local = localUrl(value, maps);
    if (!local) return value;
    if (local.pathname.startsWith('/uploads/')) return copyWorkspaceAssetUrl(value, maps);
    const match = /^\/(?:l\/)?([A-Za-z0-9_-]{1,128})\/?$/.exec(local.pathname);
    const sourceId = match?.[1];
    const pageId = sourceId && maps.pageIds.get(sourceId);
    if (!pageId || !sourceId) return undefined;
    const query = new URLSearchParams();
    const rowId = local.searchParams.get('row');
    const copiedRow = rowId && maps.rowIds.get(sourceId)?.get(rowId);
    if (copiedRow) query.set('row', copiedRow);
    const view = local.searchParams.get('view');
    if (view && isDocumentBlockId(view)) {
      const database = maps.sourceDatabases?.get(sourceId);
      if (!database || database.views.some(({ id }) => id === view)) query.set('view', view);
    }
    const linkedView = local.searchParams.get('linkedView');
    const copiedLink = linkedView && maps.linkedViewIds.get(linkedView);
    if (copiedLink && isLinkedViewId(copiedLink)) query.set('linkedView', copiedLink);
    const hash = isDocumentBlockId(local.hash.slice(1)) ? local.hash : '';
    return `/${pageId}${query.size ? `?${query}` : ''}${hash}`;
  } catch {
    return undefined;
  }
}

function copyInline(item: InlineContent, maps: WorkspaceCopyContentMaps): InlineContent {
  if (item.type === 'mention') {
    const id = item.mentionType === 'page'
      ? maps.pageIds.get(item.id)
      : maps.userIds?.has(item.id) ? item.id : undefined;
    if (id) return { ...item, id };
    return {
      type: 'text',
      text: item.mentionType === 'user' ? `@${item.name}` : item.name,
      styles: {},
    };
  }
  const { link, ...styles } = item.styles;
  const copied = link && copyLink(link, maps);
  return { ...item, styles: { ...styles, ...(copied && { link: copied }) } };
}

function copyBlock(block: Block, maps: WorkspaceCopyContentMaps): Block {
  const { linkedViewId, linkedDisplay, url, linkedSnapshot, ...props } = block.props;
  const next = {
    id: block.id,
    type: block.type,
    props,
    content: block.content.map((item) => copyInline(item, maps)),
    children: block.children.map((child) => copyBlock(child, maps)),
  };
  if (block.type === 'linkedDatabase') {
    const copied = linkedViewId && maps.linkedViewIds.get(linkedViewId);
    return copied && isLinkedViewId(copied)
      ? { ...next, props: { ...props, linkedViewId: copied, linkedDisplay } }
      : { ...next, type: 'paragraph' };
  }
  if (block.type === 'urlEmbed') {
    const copied = url && copyLink(url, maps);
    return copied && !copied.startsWith('#')
      ? { ...next, props: { ...props, url: copied } }
      : { ...next, type: 'paragraph' };
  }
  return next;
}

export function copyWorkspaceDocument(content: string, maps: WorkspaceCopyContentMaps): string {
  if (!content.trim()) return content;
  const trimmed = content.trimStart();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const parsed: unknown = JSON.parse(content);
    if (Array.isArray(parsed)) {
      if (!parsed.length) return '[]';
    } else if (!parsed || typeof parsed !== 'object' ||
      !('format' in parsed) || parsed.format !== 'markdown' ||
      !('content' in parsed) || typeof parsed.content !== 'string') {
      throw new Error('Unsupported document content');
    } else if (!parsed.content.trim()) {
      return '[]';
    }
  }
  const blocks = parseContent(content);
  if (isParseError(blocks)) throw new Error('Unsupported document content');
  const copied = blocks.map((block) => copyBlock(block, maps));
  flattenDocumentBlocks(copied);
  return JSON.stringify(copied);
}

function propertyMap(data: DbData) {
  return new Map(data.schema.properties.map((property) => [property.id, property]));
}

function canCopyProperty(
  property: DbProperty,
  properties: ReadonlyMap<string, DbProperty>,
  maps: WorkspaceCopyContentMaps,
): boolean {
  const mappedDatabase = (id: string) =>
    maps.pageIds.has(id) && (!maps.sourceDatabases || maps.sourceDatabases.has(id));
  const visited = new Set<DbProperty>();
  let current = property;
  let resolve = (id: string) => properties.get(id);
  while (current.rollup && !visited.has(current)) {
    visited.add(current);
    const { propertyId, relationPropertyId } = current.rollup;
    const databaseId = resolve(relationPropertyId)?.relation?.databaseId;
    if (!databaseId || !mappedDatabase(databaseId)) return false;
    const target = maps.sourceDatabases?.get(databaseId);
    if (!target) return true;
    resolve = (id) => target.schema.properties.find((candidate) => candidate.id === id);
    const next = resolve(propertyId);
    if (!next) return false;
    current = next;
  }
  return !current.relation || mappedDatabase(current.relation.databaseId);
}

function copySchema(data: DbData, sourceId: string, maps: WorkspaceCopyContentMaps): DbData['schema'] {
  const properties = propertyMap(data);
  return {
    properties: data.schema.properties
      .filter((property) => canCopyProperty(property, properties, maps))
      .map((property) => {
        const { relation, icon, ...fields } = property;
        const copiedIcon = icon?.startsWith('/') || (icon && /^https?:\/\//i.test(icon))
          ? copyWorkspaceAssetUrl(icon, maps)
          : icon;
        return {
          ...fields,
          ...(copiedIcon && { icon: copiedIcon }),
          ...(relation && { relation: copyDatabaseRelation(
            sourceId, property, maps.pageIds.get(relation.databaseId),
            relation.databaseId === sourceId ? data : maps.sourceDatabases?.get(relation.databaseId),
          ) }),
        };
      }),
  };
}

type MapOperand = (operand: string) => string | undefined;

function operandMapper(property: DbProperty, maps: WorkspaceCopyContentMaps): MapOperand | undefined {
  if (property.relation) {
    const targets = maps.rowIds.get(property.relation.databaseId);
    return (value) => targets?.get(value);
  }
  if (property.type === 'person' || property.type === 'created_by' || property.type === 'last_edited_by')
    return (value) => maps.userIds?.has(value) ? value : undefined;
  if (property.type === 'file') return (value) => copyWorkspaceAssetUrl(value, maps);
  if (property.type === 'url') return (value) => {
    const copied = copyLink(value, maps);
    return copied?.startsWith('/') && maps.origin ? new URL(copied, maps.origin).href : copied;
  };
  return undefined;
}

function copyOperand(
  value: DbValue,
  mapper: MapOperand,
  allowPartial = false,
): DbValue | undefined {
  if (Array.isArray(value)) {
    const items = value.map((item) => typeof item === 'string' && item ? mapper(item) : item);
    if (!allowPartial && items.includes(undefined)) return undefined;
    return items.filter((item) => item !== undefined);
  }
  return typeof value === 'string' && value ? mapper(value) : value;
}

export function copyWorkspacePropertyValue(property: DbProperty, value: DbValue, maps: WorkspaceCopyContentMaps) {
  const mapper = operandMapper(property, maps);
  const copied = mapper ? copyOperand(value, mapper, true) : value;
  return property.type === 'url' && typeof copied === 'string' && !/^https?:\/\//i.test(copied) ? undefined : copied;
}

function copyCells(
  cells: Record<string, DbValue>,
  originalProperties: ReadonlyMap<string, DbProperty>,
  activeIds: ReadonlySet<string>,
  maps: WorkspaceCopyContentMaps,
): Record<string, DbValue> {
  return Object.fromEntries(Object.entries(cells).flatMap(([id, value]) => {
    if (!activeIds.has(id)) return [];
    const copied = copyWorkspacePropertyValue(originalProperties.get(id)!, value, maps);
    if (copied === undefined) return [];
    return [[id, copied]];
  }));
}

function copyView(
  view: DbView,
  original: DbData,
  destination: DbData,
  sourceId: string,
  maps: WorkspaceCopyContentMaps,
): DbView {
  const originalProperties = propertyMap(original);
  const activeIds = new Set(destination.schema.properties.map(({ id }) => id));
  const mappers = new Map(original.schema.properties.map((property) => [property.id, operandMapper(property, maps)]));
  const copyCondition = (condition: DbFilter): DbFilter | undefined => {
    if (!activeIds.has(condition.propertyId)) return undefined;
    const mapper = mappers.get(condition.propertyId);
    if (!mapper || condition.value === undefined) return condition;
    if (!filterUsesValue(condition.operator)) {
      const { value, ...rest } = condition;
      return rest;
    }
    const value = originalProperties.get(condition.propertyId)?.type === 'url' &&
      typeof condition.value === 'string' && !isSafeDocumentLink(condition.value)
      ? condition.value
      : copyOperand(condition.value, mapper);
    return value === undefined ? undefined : { ...condition, value };
  };
  const copyExpressions = (expressions: DbFilterExpression[]): DbFilterExpression[] =>
    expressions.flatMap<DbFilterExpression>((expression) => {
      if (!isFilterGroup(expression)) {
        const copied = copyCondition(expression);
        return copied ? [copied] : [];
      }
      const filters = copyExpressions(expression.filters);
      return filters.length ? [{ ...expression, filters }] : [];
    });
  const copyKeys = (keys: string[] | undefined, propertyId: string) => {
    const mapper = mappers.get(propertyId);
    if (!keys || !mapper) return keys;
    return [...new Set(keys.flatMap((key) => {
      const value = decodeDatabaseGroupKey(key, 'combined');
      if (value === undefined) return [];
      const copied = copyOperand(value, mapper);
      if (copied === undefined) return [];
      if (copied === null) return [key];
      return [Array.isArray(copied) ? `list:${JSON.stringify(copied)}` : chartValueKey(copied)];
    }))];
  };
  const copyGroup = (settings: DbGroupSettings | null | undefined) => settings && ({
    ...settings,
    order: copyKeys(settings.order, settings.propertyId),
    hidden: copyKeys(settings.hidden, settings.propertyId),
  });
  const copyScope = (scope: DbChartGroupScope | undefined) => scope && ({
    ...scope,
    keys: copyKeys(scope.keys, scope.propertyId) ?? [],
  });
  const chart = view.chart && {
    ...view.chart,
    hiddenCategories: copyScope(view.chart.hiddenCategories),
    hiddenSeries: copyScope(view.chart.hiddenSeries),
  };
  const chartSlices = view.chartSlices?.map((slice) => {
    const category = copyScope(slice.category);
    const series = copyScope(slice.series);
    if ((category && !category.keys.length) || (series && !series.keys.length)) return { empty: true };
    return { ...slice, category, series };
  });
  const rowIds = maps.rowIds.get(sourceId);
  return linkedViewForCurrentSchema({
    ...view,
    dashboard: view.dashboard?.flatMap((row) => {
      const widgets = row.widgets.flatMap((widget) => {
        if (!widget.sourceId) return [widget];
        const copied = maps.pageIds.get(widget.sourceId);
        return copied ? [{ ...widget, sourceId: copied }] : [];
      });
      return widgets.length ? [{ ...row, widgets }] : [];
    }),
    dashboardFilters: view.dashboardFilters?.flatMap<DbDashboardFilter>((rule) => {
      const target = rule.sourceId;
      const copy = target && maps.pageIds.get(target);
      if (target && !copy) return [];
      if (rule.scope === 'source' && (!target || target === sourceId)) {
        const condition = copyCondition(rule.condition);
        return condition ? [{ ...rule, sourceId: undefined, condition }] : [];
      }
      const reference = target && maps.sourceDatabases?.get(target)?.schema.properties.find(({ id }) => id === rule.condition.propertyId);
      const property = reference || { id: rule.condition.propertyId, name: rule.propertyName, type: rule.propertyType };
      if (property.type === 'relation' && !property.relation && filterUsesValue(rule.condition.operator)) return [];
      const mapper = operandMapper(property, maps);
      const originalValue = rule.condition.value;
      const value = mapper && originalValue !== undefined ? copyOperand(originalValue, mapper) : originalValue;
      return originalValue !== undefined && value === undefined ? []
        : [{ ...rule, sourceId: copy || undefined, condition: { ...rule.condition, value } }];
    }),
    filters: copyExpressions(view.filters),
    conditionalColors: view.conditionalColors?.flatMap((rule) => {
      const condition = copyCondition(rule.condition);
      return condition ? [{ ...rule, condition }] : [];
    }),
    groupSettings: copyGroup(view.groupSettings),
    subGroupSettings: copyGroup(view.subGroupSettings),
    rowOrder: view.rowOrder?.flatMap((id) => {
      const copied = rowIds?.get(id);
      return copied ? [copied] : [];
    }),
    chart,
    chartSlices,
  }, destination);
}

export function copyWorkspaceDatabaseView(
  view: DbView,
  data: DbData,
  sourceId: string,
  maps: WorkspaceCopyContentMaps,
): DbView {
  return copyView(view, data, { ...data, schema: copySchema(data, sourceId, maps) }, sourceId, maps);
}

export function copyWorkspaceDatabase(
  data: DbData,
  sourceId: string,
  maps: WorkspaceCopyContentMaps,
): DbData {
  const schema = copySchema(data, sourceId, maps);
  const activeIds = new Set(schema.properties.map(({ id }) => id));
  const originalProperties = propertyMap(data);
  const rowIds = maps.rowIds.get(sourceId);
  const copyRow = (row: DbRow): DbRow[] => {
    const id = rowIds?.get(row.id);
    if (!id) return [];
    const pageId = row.pageId && maps.pageIds.get(row.pageId);
    const parentRowId = row.parentRowId && rowIds?.get(row.parentRowId);
    const dependsOn = row.dependsOn?.flatMap((predecessor) => {
      const copied = rowIds?.get(predecessor);
      return copied ? [copied] : [];
    });
    return [{
      id,
      cells: copyCells(row.cells, originalProperties, activeIds, maps),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      pageFullWidth: row.pageFullWidth,
      ...(pageId && { pageId }),
      ...(parentRowId && { parentRowId }),
      ...(dependsOn?.length && { dependsOn }),
    }];
  };
  const rowLayoutTabs = data.rowLayoutTabs && {
    enabled: data.rowLayoutTabs.enabled,
    tabs: data.rowLayoutTabs.tabs.flatMap((tab) => {
      const copied = maps.pageIds.get(tab.sourceId);
      if (!copied) return [];
      const related = tab.sourceId === sourceId ? data : maps.sourceDatabases?.get(tab.sourceId);
      if (!related && maps.sourceDatabases) return [];
      if (related && !related.views.some(({ id }) => id === tab.viewId)) return [];
      if (tab.relationPropertyId && related &&
        propertyMap(related).get(tab.relationPropertyId)?.relation?.databaseId !== sourceId) return [];
      return [{ ...tab, sourceId: copied }];
    }),
  };
  const destination: DbData = {
    ...data,
    revision: 0,
    schema,
    rows: data.rows.flatMap(copyRow),
    uniqueIdCounter: undefined,
    templates: data.templates?.map((template) => ({
      ...template,
      cells: copyCells(template.cells, originalProperties, activeIds, maps),
      content: copyWorkspaceDocument(template.content, maps),
    })),
    dependencies: dependencySettingsForSchema(data.dependencies, schema.properties),
    rowLayoutTabs,
    structureLock: undefined,
  };
  return normalizeDatabase({
    ...destination,
    views: data.views.map((view) => copyView(withoutDatabaseFormSharing(view), data, destination, sourceId, maps)),
  });
}
