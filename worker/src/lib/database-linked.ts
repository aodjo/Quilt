import { pruneDatabaseSorts, type DbChartGroupScope, type DbData, type DbGroupSettings, type DbView } from './database-types';
import type { Block } from '../../../client/src/lib/editor/block-types';
import { chartAggregations, chartDateBucket, chartPropertyAllowed } from './database-chart';
import { databaseCalendarDateProperties } from './database-formula';
import { filterConditions, pruneFilterExpressions } from './database-filters';
import { pruneViewConditionalColors } from './database-conditional-colors';
import { databaseDateFilterPropertyAllowed, isTypedDatabaseDateFilter } from './database-date-filter';
import {
  databaseGroupKeyStatus,
  databaseGroupModes,
  databaseGroupMultiMode,
  getGroupProperty,
  isDatabaseGroupRange,
  isDatabaseGroupTimeZone,
  legacyDatabaseGroupWeekStart,
  migrateDatabaseGroupKeys,
  type GroupAxis,
} from './database-grouping';

export interface LinkedDatabaseViewWrite {
  id: string;
  sourceId: string;
  pageId: string;
  viewJson: string;
  requestHash: string;
  anchorId?: string;
}

export interface LinkedDatabaseViewData {
  sourceId: string;
  previousSourceId?: string;
  sourceViewId?: string;
  data: DbData;
  viewRevision: string;
  canConfigure: boolean;
  container?: boolean;
  openSourcePage?: boolean;
}

export interface DatabaseSourceView {
  id: string;
  sourceId?: string;
  sourceTitle?: string;
  owned?: boolean;
  previousViewId?: string;
  view?: Pick<DbView, 'id' | 'name' | 'type'>;
}

export class LinkedDatabaseBlockPendingError extends Error {
  constructor() { super('The database block is not in the saved document yet'); }
}

export const LINKED_VIEW_INSERT =
  'INSERT INTO linked_database_views(id,source_id,page_id,view_json,request_hash) VALUES (?,?,?,?,?)';

export function linkedViewInsertValues(write: LinkedDatabaseViewWrite) {
  return [write.id, write.sourceId, write.pageId, write.viewJson, write.requestHash];
}

export function isLinkedViewId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
}

export function isUnconfiguredDatabaseBlock(block: Block): boolean {
  return block.type === 'linkedDatabase' && block.props.linkedViewId === undefined && block.props.linkedDisplay === undefined;
}

export function containsLinkedView(blocks: Block[], id: string): boolean {
  return blocks.some(
    (block) =>
      (block.type === 'linkedDatabase' && block.props.linkedViewId === id) ||
      containsLinkedView(block.children, id),
  );
}

export function appendLinkedViewBlock(blocks: Block[], id: string, anchorId?: string): Block[] {
  if (anchorId) {
    function connect(list: Block[]): Block[] | undefined {
      for (const [index, block] of list.entries()) {
        if (block.id === anchorId) {
          if (!isUnconfiguredDatabaseBlock(block) || block.content.length)
            throw new Error('The database block already has a source');
          const connected = { ...block, props: { ...block.props, linkedViewId: id } };
          return [...list.slice(0, index), connected, ...list.slice(index + 1)];
        }
        const children = connect(block.children);
        if (children) return [...list.slice(0, index), { ...block, children }, ...list.slice(index + 1)];
      }
    }
    const next = connect(blocks);
    if (!next) throw new LinkedDatabaseBlockPendingError();
    return next;
  }
  const blockId = `linked_${id}`;
  const contains = (list: Block[]): boolean =>
    list.some((block) => block.id === blockId || contains(block.children));
  if (contains(blocks)) throw new Error('The linked database block already exists');
  const block: Block = {
    id: blockId,
    type: 'linkedDatabase',
    props: { linkedViewId: id },
    content: [],
    children: [],
  };
  const last = blocks.at(-1);
  if (
    last?.type === 'paragraph' &&
    !last.children.length &&
    last.content.every((item) => item.type === 'text' && !item.text)
  ) {
    return [...blocks.slice(0, -1), block, last];
  }
  return [
    ...blocks,
    block,
    { id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [], children: [] },
  ];
}

export function visibleDatabaseSourceViews(data: DbData): DbView[] {
  if (!data.retainedSourceViewIds?.length) return data.views;
  const retained = new Set(data.retainedSourceViewIds);
  return data.views.filter(({ id }) => !retained.has(id));
}

export function linkedViewForCurrentSchema(view: DbView, data: DbData): DbView {
  const properties = new Map(data.schema.properties.map((property) => [property.id, property]));
  const present = (id?: string) => (id && properties.has(id) ? id : undefined);
  const grouping = {
    type: view.type,
    groupBy: present(view.groupBy),
    subGroupBy: present(view.subGroupBy),
  };
  if (view.type === 'board' && grouping.groupBy && getGroupProperty(data, grouping)?.id !== grouping.groupBy)
    grouping.groupBy = undefined;
  if (!getGroupProperty(data, grouping, 'subgroup')) grouping.subGroupBy = undefined;
  const groupSettings = (settings: DbGroupSettings | null | undefined, axis: GroupAxis) => {
    const property = getGroupProperty(data, grouping, axis);
    if (!settings || settings.propertyId !== property?.id) return undefined;
    const mode = databaseGroupMultiMode(view.type, property);
    const modes = databaseGroupModes(property);
    const repaired = { ...settings };
    if (repaired.mode && !modes.includes(repaired.mode)) delete repaired.mode;
    if (repaired.range && (!modes.includes('numberRange') || !isDatabaseGroupRange(repaired.range)))
      delete repaired.range;
    if (repaired.timeZone && (!modes.includes('relative') || !isDatabaseGroupTimeZone(repaired.timeZone)))
      delete repaired.timeZone;
    const legacyWeekStart = legacyDatabaseGroupWeekStart(property, repaired);
    if (legacyWeekStart === undefined) delete repaired.weekStartsOn;
    else repaired.weekStartsOn = legacyWeekStart;
    const valid = (key: string) => databaseGroupKeyStatus(property, key, mode, repaired) === 'valid';
    for (const field of ['order', 'hidden'] as const) {
      const keys = settings[field];
      if (keys) repaired[field] = migrateDatabaseGroupKeys(property, keys, field).filter(valid);
    }
    return repaired;
  };
  const date = (id?: string, calendar = false) => {
    const property = id ? properties.get(id) : undefined;
    const allowed = property && (chartDateBucket(property, undefined) || (calendar && (property.type === 'formula' || property.type === 'rollup') &&
      databaseCalendarDateProperties(data.schema.properties).some((entry) => entry.id === id)));
    return allowed ? id : undefined;
  };
  const groupValid = (scope: DbChartGroupScope, axis: 'category' | 'series') => {
    const property = properties.get(scope.propertyId);
    return (
      !!property &&
      chartPropertyAllowed(property, axis) &&
      chartDateBucket(property, scope.dateBucket) === scope.dateBucket
    );
  };
  const chart = view.chart && { ...view.chart };
  if (chart) {
    for (const role of ['category', 'series', 'value'] as const) {
      const field = `${role}Property` as const;
      const property = properties.get(chart[field] ?? '');
      if (!property || !chartPropertyAllowed(property, role)) delete chart[field];
    }
    if (
      chart.aggregation &&
      !chartAggregations(properties.get(chart.valueProperty ?? '')).includes(chart.aggregation)
    )
      delete chart.aggregation;
    if (chart.hiddenCategories && !groupValid(chart.hiddenCategories, 'category'))
      delete chart.hiddenCategories;
    if (chart.hiddenSeries && !groupValid(chart.hiddenSeries, 'series')) delete chart.hiddenSeries;
  }
  const staleFilter = filterConditions(view.filters).some(
    (filter) => filter.statusTargets === undefined && !properties.has(filter.propertyId),
  );
  const statusDisplay = view.statusDisplay && Object.fromEntries(
    Object.entries(view.statusDisplay).filter(([id, display]) =>
      display === 'checkbox' && properties.get(id)?.type === 'status',
    ),
  );
  const chartSlices = staleFilter
    ? [{ empty: true }]
    : view.chartSlices?.map((slice) => {
        for (const axis of ['category', 'series'] as const) {
          const scope = slice[axis];
          if (scope && !groupValid(scope, axis)) return { empty: true };
        }
        if (slice.measure) {
          const property = properties.get(slice.measure.propertyId);
          if (
            !property ||
            !chartPropertyAllowed(property, 'value') ||
            !chartAggregations(property).includes(slice.measure.aggregation)
          )
            return { empty: true };
        }
        return slice;
      });
  return pruneViewConditionalColors({
    ...view,
    defaultTemplateId:
      view.defaultTemplateId === null ||
      data.templates?.some((template) => template.id === view.defaultTemplateId)
        ? view.defaultTemplateId
        : undefined,
    filters: pruneFilterExpressions(view.filters, (filter) => {
      if (filter.statusTargets !== undefined) return true;
      const property = properties.get(filter.propertyId);
      return !!property && (!isTypedDatabaseDateFilter(filter) || databaseDateFilterPropertyAllowed(property));
    }),
    sorts: pruneDatabaseSorts(view.sorts, data.schema.properties),
    propertyOrder: [
      ...new Set([...view.propertyOrder.filter((id) => properties.has(id)), ...properties.keys()]),
    ],
    hiddenProperties: view.hiddenProperties.filter((id) => properties.has(id)),
    widths: Object.fromEntries(Object.entries(view.widths).filter(([id]) => properties.has(id))),
    statusDisplay: statusDisplay && Object.keys(statusDisplay).length ? statusDisplay : undefined,
    ...grouping,
    groupSettings: groupSettings(view.groupSettings, 'group'),
    subGroupSettings: groupSettings(view.subGroupSettings, 'subgroup'),
    dateProperty: date(view.dateProperty, view.type === 'calendar'),
    timelineEndProperty: date(view.timelineEndProperty),
    mapBy: view.type === 'map' && view.mapBy && properties.get(view.mapBy)?.type === 'place' ? view.mapBy : undefined,
    timelineColumns: view.timelineColumns?.filter(({ propertyId }) => properties.has(propertyId)),
    wrappedProperties: view.wrappedProperties?.filter((id) => properties.has(id)),
    frozenThrough: present(view.frozenThrough),
    compactCounts: view.compactCounts?.filter((id) => properties.has(id)),
    aggregations:
      view.aggregations &&
      Object.fromEntries(Object.entries(view.aggregations).filter(([id]) => properties.has(id))),
    chart,
    chartSlices,
  }, data.schema.properties);
}
