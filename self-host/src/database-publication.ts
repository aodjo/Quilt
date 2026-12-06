import type { Page } from '../../worker/src/types';
import type { DbData, DbView } from '../../worker/src/lib/database-types';
import type { Block } from '../../client/src/lib/editor/block-types';
import { subItemViewRows } from '../../client/src/lib/databaseSubItems';
import { isParseError, parseContent } from '../../client/src/lib/editor/serialization';
import {
  normalizeDatabase, projectDatabaseRowLayoutTabs, projectDatabaseStructureLock, projectDatabaseTemplates,
} from '../../worker/src/lib/database';
import { pruneDependencyLinks } from '../../worker/src/lib/database-dependencies';
import { withoutDatabaseFormViews } from '../../worker/src/lib/database-form';
import { canUseDashboardView, localDashboardWidgets } from '../../worker/src/lib/database-dashboard';
import { evaluateDatabase } from '../../worker/src/lib/database-formula';
import { getPage, getPageContent } from '../../worker/src/db/pages';
import { linkPermission, pagePermission } from '../../worker/src/db/permissions';
import { projectChartGroupScopes } from '../../worker/src/lib/database-chart';
import { projectDatabaseGroupSettings } from '../../worker/src/lib/database-grouping';
import { projectDatabaseConditionalColors } from '../../worker/src/lib/database-conditional-colors';
import {
  createDatabaseDateFilterContext,
  snapshotDatabaseDateFilterContext,
  viewHasDatabaseDateFilters,
  type DatabaseDateFilterContext,
} from '../../worker/src/lib/database-date-filter';
import { isLinkedViewId, linkedViewForCurrentSchema } from '../../worker/src/lib/database-linked';
import { projectPublicDatabaseView } from '../../worker/src/lib/database-public-view';
import { databaseRowLayoutTabRelation, databaseRowLayoutTabRowIndex } from '../../worker/src/lib/database-row-layout';
import { validateBlocks } from '../shared/document';

export const MAX_PUBLICATION_BYTES = 4 * 1024 * 1024;
export class PublicationSizeError extends Error {
  constructor() {
    super('Publication is too large');
  }
}
function validatePublicationSize(bytes: number) {
  if (bytes > MAX_PUBLICATION_BYTES) throw new PublicationSizeError();
}

/** Freeze public values without exposing data from private related databases. */
export async function databasePublication(
  db: D1Database,
  page: Page,
  read: (id: string) => Promise<DbData>,
  publisherId?: string,
  dateContext: DatabaseDateFilterContext = createDatabaseDateFilterContext(),
): Promise<DbData> {
  const data = localDashboardWidgets(withoutDatabaseFormViews(normalizeDatabase(await read(page.id))), page.id),
    related: Record<string, DbData> = Object.assign(Object.create(null), { [page.id]: data });
  const sources = new Map<string, Promise<DbData | null>>();
  const resolveSource = (id: string) => {
    if (id === page.id) return Promise.resolve(data);
    const existing = sources.get(id);
    if (existing) return existing;
    const requested = (async () => {
      const target = await getPage(db, id);
      if (target?.type !== 'database' || target.wrappedKey || target.workspaceId !== page.workspaceId ||
          !(await linkPermission(db, target))) return null;
      try {
        return withoutDatabaseFormViews(normalizeDatabase(await read(id)));
      } catch {
        return null;
      }
    })();
    sources.set(id, requested);
    return requested;
  };
  const queue = [data];
  for (let cursor = 0; cursor < queue.length && cursor < 32; cursor++) {
    for (const property of queue[cursor].schema.properties) {
      const id = property.relation?.databaseId;
      if (!id || related[id] || queue.length >= 32) continue;
      const value = await resolveSource(id);
      if (value) {
        related[id] = value;
        queue.push(value);
      }
    }
  }
  const publicRelated = Object.fromEntries(Object.entries(related).map(([id, collection]) => {
    const privateProperties = collection.schema.properties.filter((property) =>
      property.relation && !related[property.relation.databaseId]);
    if (!privateProperties.length) return [id, collection];
    const blank = Object.fromEntries(privateProperties.map(({ id }) => [id, []]));
    return [id, { ...collection, rows: collection.rows.map((row) => ({ ...row, cells: { ...row.cells, ...blank } })) }];
  }));
  const publicData = publicRelated[page.id];
  const result = evaluateDatabase(publicData, publicRelated, dateContext.now);
  const tabs = await Promise.all((data.rowLayoutTabs?.tabs ?? []).map(async (tab) => {
    const source = await resolveSource(tab.sourceId);
    const view = source?.views.find(({ id, type }) => id === tab.viewId && canUseDashboardView(type));
    return source && view &&
      (!tab.relationPropertyId || databaseRowLayoutTabRelation(source, page.id, tab.relationPropertyId))
      ? [{ tab, source, view }]
      : [];
  })).then((entries) => entries.flat());
  const readableTabs = new Set(tabs.map(({ tab }) => tab.id));
  const relationOptions: NonNullable<DbData['relationOptions']> = {};
  for (const property of data.schema.properties) {
    const target = property.relation && publicRelated[property.relation.databaseId];
    if (target) {
      const title = target.schema.properties.find((property) => property.type === 'title')!;
      relationOptions[property.id] = target.rows.map((row) => ({
        id: row.id,
        title: String(row.cells[title.id] ?? ''),
      }));
    }
  }
  const snapshot = projectDatabaseConditionalColors(projectDatabaseGroupSettings(projectChartGroupScopes({
    ...projectDatabaseTemplates(projectDatabaseStructureLock(
      projectDatabaseRowLayoutTabs(publicData, ({ id }) => readableTabs.has(id)),
    )),
    ...result,
    relationOptions,
  })), { relatedRows: relationOptions });
  const dateFilterSnapshot = snapshotDatabaseDateFilterContext(snapshot, dateContext);
  if (dateFilterSnapshot) snapshot.dateFilterSnapshot = dateFilterSnapshot;
  if (!publisherId) return snapshot;

  const views: Record<string, DbData> = Object.create(null);
  const bodies: Record<string, string> = Object.create(null);
  const rowScopes: Record<string, Record<string, string[]>> = Object.create(null);
  let bytes = Buffer.byteLength(JSON.stringify(snapshot));
  validatePublicationSize(bytes);
  const track = (id: string, value: DbData | string | Record<string, string[]>) => {
    // A one-entry object includes both delimiters, which cover its separator in the map.
    bytes += Buffer.byteLength(JSON.stringify({ [id]: value }));
    validatePublicationSize(bytes);
  };
  if (data.rowLayoutTabs?.enabled) {
    const hostLinkPermission = await linkPermission(db, page);
    const hostIds = new Set(data.rows.map(({ id }) => id));
    for (const { tab, source, view } of tabs) {
      const selection = tab.relationPropertyId === undefined ? undefined
        : databaseRowLayoutTabRowIndex(source, tab.relationPropertyId, hostIds);
      const projected = await projectPublicDatabaseView(tab.sourceId, source, view, async (id) =>
        id === page.id && !hostLinkPermission ? null : resolveSource(id), selection, { dateContext, frozen: true });
      track(tab.id, projected.data);
      views[tab.id] = projected.data;
      if (projected.rowScopes) {
        track(tab.id, projected.rowScopes);
        rowScopes[tab.id] = projected.rowScopes;
      }
    }
  }
  for (const row of data.rows) {
    if (!row.pageId) continue;
    const child = await getPage(db, row.pageId);
    if (!child || child.type !== 'doc' || child.wrappedKey || child.parentId !== page.id ||
        child.workspaceId !== page.workspaceId || !(await linkPermission(db, child)) ||
        !(await pagePermission(db, publisherId, child))) continue;
    const content = await getPageContent(db, child.id);
    if (content?.type !== 'doc' || !content.content.trim()) continue;
    const blocks = parseContent(content.content);
    if (isParseError(blocks)) continue;
    try {
      validateBlocks(blocks);
    } catch {
      continue;
    }
    const body = JSON.stringify(await freezeLinkedDatabaseBlocks(db, child, blocks, read, true, dateContext));
    track(row.id, body);
    bodies[row.id] = body;
  }
  if (Object.keys(views).length || Object.keys(bodies).length)
    snapshot.publishedRowLayout = {
      views,
      ...(Object.keys(bodies).length && { bodies }),
      ...(Object.keys(rowScopes).length && { rowScopes }),
    };
  return snapshot;
}

export async function freezeLinkedDatabaseBlocks(
  db: D1Database,
  page: Page,
  blocks: Block[],
  read: (id: string) => Promise<DbData>,
  itemBody = false,
  dateContext: DatabaseDateFilterContext = createDatabaseDateFilterContext(),
): Promise<Block[]> {
  const sources = new Map<string, DbData | null>();
  const snapshots = new Map<string, string | undefined>();
  let snapshotSize = 0;
  const resolve = async (id: string) => {
    if (snapshots.has(id)) return snapshots.get(id);
    const link = await db
      .prepare(`SELECT source_id,view_json FROM linked_database_views WHERE id=? AND page_id=? AND host_kind='document'
        AND (view_json ->> 'type') IS NOT 'form'`)
      .bind(id, page.id)
      .first<{ source_id: string; view_json: string }>();
    if (link && !sources.has(link.source_id)) {
      const source = await getPage(db, link.source_id);
      const allowed =
        source?.type === 'database' &&
        !source.wrappedKey &&
        source.workspaceId === page.workspaceId &&
        (await linkPermission(db, source));
      let data: DbData | null = null;
      if (source && allowed) {
        try {
          data = await databasePublication(db, source, read, undefined, dateContext);
        } catch {
          /* The current publisher cannot read this source. */
        }
      }
      sources.set(link.source_id, data);
    }
    const source = link && sources.get(link.source_id);
    let serialized: string | undefined;
    if (link && source) {
      const storedView = JSON.parse(link.view_json) as DbView;
      if (storedView.type === 'dashboard') {
        const { rowLayoutTabs: _tabs, ...snapshot } = source;
        serialized = JSON.stringify(snapshot);
        snapshots.set(id, serialized);
        return serialized;
      }
      const view = linkedViewForCurrentSchema(storedView, source);
      view.id = 'linked-table';
      const data = projectChartGroupScopes(
        projectDatabaseTemplates({ ...source, views: [view], defaultViewId: view.id }),
      );
      if (itemBody) delete data.rowLayoutTabs;
      const rows = subItemViewRows(data, data.views[0], '', dateContext);
      const ids = new Set(rows.map((row) => row.id));
      const matched = <T>(values: Record<string, T> | undefined) =>
        values && Object.fromEntries(Object.entries(values).filter(([rowId]) => ids.has(rowId)));
      // This subset has already passed the linked view filters, including its hierarchy filter.
      const views = data.subItemsEnabled && view.type !== 'chart'
        ? [{ ...data.views[0], filters: [], chartSlices: undefined, subItemsFilter: undefined }]
        : viewHasDatabaseDateFilters(view, data.schema.properties)
          ? [{ ...view, filters: [] }] : data.views;
      const snapshot = projectDatabaseGroupSettings({
        ...data,
        views,
        rows: rows.map((record) => {
          const row = pruneDependencyLinks(record, ids);
          if (!row.parentRowId || ids.has(row.parentRowId)) return row;
          const copy = { ...row };
          delete copy.parentRowId;
          return copy;
        }),
        computed: matched(data.computed),
        errors: matched(data.errors),
      }, { includedRowsOnly: true });
      const safe = projectDatabaseConditionalColors(snapshot, { relatedRows: snapshot.relationOptions });
      const fixedDate = snapshotDatabaseDateFilterContext(safe, dateContext);
      if (fixedDate) safe.dateFilterSnapshot = fixedDate;
      else if (safe.dateFilterSnapshot) delete safe.dateFilterSnapshot;
      serialized = JSON.stringify(safe);
    }
    snapshots.set(id, serialized);
    return serialized;
  };
  const visit = async (input: Block[]): Promise<Block[]> => {
    const result: Block[] = [];
    for (const block of input) {
      const copy = { ...block, props: { ...block.props }, children: await visit(block.children) };
      if (copy.type === 'linkedDatabase') {
        const id = copy.props.linkedViewId;
        copy.id = crypto.randomUUID();
        delete copy.props.linkedViewId;
        delete copy.props.linkedSnapshot;
        if (isLinkedViewId(id)) {
          const snapshot = await resolve(id);
          snapshotSize += snapshot ? Buffer.byteLength(snapshot) : 0;
          validatePublicationSize(snapshotSize);
          copy.props.linkedSnapshot = snapshot;
        }
      }
      result.push(copy);
    }
    return result;
  };
  return visit(blocks);
}
