import { isLinkedViewId } from '../lib/database-linked';
import { DATABASE_VIEW_TYPES, type DbView } from '../lib/database-types';
import {
  SIDEBAR_HOME_TAB, SIDEBAR_NAME_LIMIT, SIDEBAR_PIN_COMPUTED_TYPES, SIDEBAR_PIN_DEFAULT_ITEM_LIMIT,
  SIDEBAR_PIN_ITEM_LIMITS, SIDEBAR_PIN_LIMIT, SIDEBAR_PIN_VIEW_TYPES, SIDEBAR_TAB_LIMIT,
  canPinSidebarView, type SidebarChange, type SidebarLayout, type SidebarPinPatch, type SidebarPinTarget,
  type SidebarViewPin,
} from '../lib/sidebar-types';
import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery } from './permissions';

interface SidebarActor { userId: string; workspaceId: string }
interface PinLookup {
  key: string;
  target: SidebarPinTarget;
  sourceId?: string;
  sourceCreatedAt?: number;
  hostId?: string;
  hostCreatedAt?: number;
}
interface StoredPin extends PinLookup {
  sourceId: string;
  sourceCreatedAt: number;
  hostCreatedAt?: number;
  label?: string;
  itemLimit?: number;
  hidePageIcon?: boolean;
}
interface StoredTab { id: string; name?: string; pins: StoredPin[] }
interface StoredLayout { tabs: StoredTab[]; revision: number }
interface PinDetails {
  key: string;
  databaseId: string;
  databaseName: string;
  viewId: string;
  viewType: DbView['type'];
  previewAvailable: 0 | 1;
  name: string;
  sourceCreatedAt: number;
  hostCreatedAt: number | null;
  hostPageId: string | null;
  blockId: string | null;
}

export class SidebarError extends Error {
  constructor(readonly code: 'tabLimit' | 'pinLimit' | 'conflict' | 'forbidden' | 'notFound') {
    super(code);
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const isName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.trim().length <= SIDEBAR_NAME_LIMIT;
const isLimit = (value: unknown): value is number => SIDEBAR_PIN_ITEM_LIMITS.some((limit) => limit === value);

function parseTarget(value: unknown): SidebarPinTarget | null {
  if (!record(value)) return null;
  if (value.kind === 'database' && isId(value.databaseId) && isId(value.viewId))
    return { kind: value.kind, databaseId: value.databaseId, viewId: value.viewId };
  if (value.kind === 'linked' && isLinkedViewId(value.linkId))
    return { kind: value.kind, linkId: value.linkId };
  return null;
}

function parsePinPatch(raw: unknown): SidebarPinPatch | null {
  if (!record(raw) || Object.keys(raw).some((key) => !['label', 'itemLimit', 'hidePageIcon'].includes(key))) return null;
  const { label, itemLimit, hidePageIcon } = raw;
  if (label !== undefined && label !== null && !isName(label)) return null;
  if (itemLimit !== undefined && !isLimit(itemLimit)) return null;
  if (hidePageIcon !== undefined && typeof hidePageIcon !== 'boolean') return null;
  return {
    ...(label !== undefined && { label: typeof label === 'string' ? label.trim() : null }),
    ...(itemLimit !== undefined && { itemLimit }),
    ...(hidePageIcon !== undefined && { hidePageIcon }),
  };
}

export function parseSidebarChange(raw: unknown): SidebarChange | null {
  if (!record(raw)) return null;
  const { type, id, name, tabId, pinId, beforeId } = raw;
  if (type === 'tab.add' || type === 'tab.rename')
    return isId(id) && id !== SIDEBAR_HOME_TAB && isName(name) ? { type, id, name: name.trim() } : null;
  if (type === 'tab.delete') return isId(id) && id !== SIDEBAR_HOME_TAB ? { type, id } : null;
  if (type === 'tab.move') return isId(id) && id !== SIDEBAR_HOME_TAB &&
    (beforeId === null || (isId(beforeId) && beforeId !== SIDEBAR_HOME_TAB)) ? { type, id, beforeId } : null;
  if (!isId(tabId)) return null;
  if (type === 'pin.add') {
    const target = parseTarget(raw.target);
    return target ? { type, tabId, target } : null;
  }
  if (!isId(pinId)) return null;
  if (type === 'pin.delete') return { type, tabId, pinId };
  if (type === 'pin.move') return beforeId === null || isId(beforeId) ? { type, tabId, pinId, beforeId } : null;
  if (type === 'pin.update') {
    const patch = parsePinPatch(raw.patch);
    return patch ? { type, tabId, pinId, patch } : null;
  }
  return null;
}

const scope = `sidebar_scope(user_id,workspace_id) AS (VALUES (?,?))`;
const authorizedWorkspace = `(EXISTS(SELECT 1 FROM workspace_members member
  WHERE member.workspace_id=s.workspace_id AND member.user_id=s.user_id)
  OR EXISTS(SELECT 1 FROM page_permissions permission JOIN pages_meta page ON page.id=permission.page_id
    WHERE page.workspace_id=s.workspace_id AND page.scope IN ('personal','team') AND permission.user_id=s.user_id))`;
const canRead = (pageId: string) => `(${pagePermissionRankQuery(false, pageId, 's.user_id')})>0`;
const legacyView = '[{"id":"default","name":"Table","type":"table"}]';
const viewTypes = SIDEBAR_PIN_VIEW_TYPES.map((type) => `'${type}'`).join(',');
const allViewTypes = DATABASE_VIEW_TYPES.map((type) => `'${type}'`).join(',');
const computedTypes = SIDEBAR_PIN_COMPUTED_TYPES.map((type) => `'${type}'`).join(',');
const databaseContent = "CASE WHEN json_valid(database_body.content) THEN database_body.content ELSE '{}' END";
const hostBlocks = `CASE WHEN json_valid(host_body.content) THEN
  CASE WHEN json_type(host_body.content)='array' THEN host_body.content ELSE '[]' END ELSE '[]' END`;

/** Select metadata from exact authorized view/host generations. Reused inside the layout write. */
const pinDetails = (targets = '?') => `
  wanted_pins AS (
    SELECT value ->> '$.key' AS key,value ->> '$.target.kind' AS kind,
      value ->> '$.target.databaseId' AS databaseId,value ->> '$.target.viewId' AS viewId,
      value ->> '$.target.linkId' AS linkId,value ->> '$.sourceCreatedAt' AS sourceCreatedAt,
      value ->> '$.hostCreatedAt' AS hostCreatedAt,value ->> '$.sourceId' AS sourceId,value ->> '$.hostId' AS hostId
    FROM json_each(${targets})
  ),
  pin_sources AS (
    SELECT w.key,source.id AS databaseId,source.title AS databaseName,source.created_at AS sourceCreatedAt,
      host.id AS hostPageId,host.created_at AS hostCreatedAt,
      CASE WHEN w.kind='linked' THEN (
        WITH RECURSIVE blocks(value) AS (
          SELECT value FROM json_each(${hostBlocks}) WHERE type='object'
          UNION ALL
          SELECT child.value FROM blocks JOIN json_each(CASE WHEN json_type(blocks.value,'$.children')='array'
            THEN blocks.value -> '$.children' ELSE '[]' END) child WHERE child.type='object'
        )
        SELECT value ->> '$.id' FROM blocks WHERE value ->> '$.type'='linkedDatabase'
          AND value ->> '$.props.linkedViewId'=linked.id AND json_type(value,'$.id')='text' LIMIT 1
      ) END AS blockId,
      COALESCE(w.viewId,linked.id) AS viewId,
      CASE WHEN w.kind='linked' THEN
        CASE WHEN json_valid(linked.view_json) THEN json_array(json(linked.view_json)) ELSE '[]' END
      ELSE COALESCE(NULLIF((${databaseContent}) -> '$.views','null'),'${legacyView}') END AS views,
      (${databaseContent}) -> '$.schema.properties' AS properties
    FROM wanted_pins w CROSS JOIN sidebar_scope s
    LEFT JOIN linked_database_views linked ON w.kind='linked' AND linked.id=w.linkId
    JOIN pages_meta source ON source.id=COALESCE(w.databaseId,linked.source_id) AND source.workspace_id=s.workspace_id
    JOIN page_content database_body ON database_body.page_id=source.id AND database_body.type='database'
    LEFT JOIN pages_meta host ON host.id=linked.page_id AND host.workspace_id=s.workspace_id AND host.type='doc'
    LEFT JOIN page_content host_body ON host_body.page_id=host.id AND host_body.type='doc'
    WHERE source.type='database' AND NULLIF(source.wrapped_key,'') IS NULL AND json_valid(database_body.content)
      AND (w.sourceId IS NULL OR source.id=w.sourceId)
      AND (w.sourceCreatedAt IS NULL OR source.created_at=w.sourceCreatedAt)
      AND ${canRead('source.id')} AND NOT ${pageArchiveExistsSql('source.id')}
      AND (w.kind='database' OR (
        host.id IS NOT NULL AND NULLIF(host.wrapped_key,'') IS NULL
        AND (w.hostId IS NULL OR host.id=w.hostId)
        AND (w.hostCreatedAt IS NULL OR host.created_at=w.hostCreatedAt)
        AND ${canRead('host.id')} AND NOT ${pageArchiveExistsSql('host.id')}
      ))
  ),
  pinned_views AS (
    SELECT source.key,source.databaseId,source.databaseName,source.sourceCreatedAt,source.hostPageId,
      source.hostCreatedAt,source.blockId,source.viewId,
      view.value ->> '$.name' AS name,COALESCE(view.value ->> '$.type','table') AS viewType,
      (COALESCE(view.value ->> '$.type','table') IN (${viewTypes})
        AND NOT EXISTS (SELECT 1 FROM json_each(json_extract(view.value,
          '$.groupBy','$.subGroupBy','$.groupSettings.propertyId','$.subGroupSettings.propertyId'))
          WHERE type='text' AND value<>'')
        AND NOT EXISTS (SELECT 1 FROM json_tree(view.value,'$.filters') filter
          JOIN json_each(source.properties) property ON property.type='object' AND property.value ->> '$.id'=filter.value
          WHERE filter.key='propertyId' AND filter.type='text' AND property.value ->> '$.type' IN (${computedTypes}))
        AND NOT EXISTS (SELECT 1 FROM json_each(view.value,'$.sorts') sort
          JOIN json_each(source.properties) property ON property.type='object'
            AND property.value ->> '$.id'=sort.value ->> '$.propertyId'
          WHERE sort.type='object' AND property.value ->> '$.type' IN (${computedTypes}))) AS previewAvailable
    FROM pin_sources source JOIN json_each(source.views) view ON view.type='object'
    WHERE view.value ->> '$.id'=source.viewId AND json_type(view.value,'$.name')='text'
      AND (source.hostPageId IS NULL OR source.blockId IS NOT NULL)
      AND COALESCE(view.value ->> '$.type','table') IN (${allViewTypes})
  )`;

const storedLayout = `sidebar_settings AS (
  SELECT COALESCE(layout.revision,0) AS revision,layout.tabs_json AS tabsJson
  FROM sidebar_scope s LEFT JOIN sidebar_layouts layout
    ON layout.user_id=s.user_id AND layout.workspace_id=s.workspace_id WHERE ${authorizedWorkspace}
)`;
type SidebarSettingRow = { tabsJson: string | null; revision: number };

function settingsStatement(db: D1Database, actor: SidebarActor) {
  return db.prepare(`WITH ${scope}, ${storedLayout} SELECT * FROM sidebar_settings`)
    .bind(actor.userId, actor.workspaceId);
}

function readSettings(row: SidebarSettingRow | null | undefined): StoredLayout | null {
  if (!row) return null;
  const tabs: StoredTab[] = row.tabsJson ? JSON.parse(row.tabsJson) : [];
  if (!tabs.some(({ id }) => id === SIDEBAR_HOME_TAB)) tabs.unshift({ id: SIDEBAR_HOME_TAB, pins: [] });
  return { tabs, revision: row.revision };
}

async function findPins(db: D1Database, actor: SidebarActor, pins: readonly PinLookup[]) {
  if (!pins.length) return new Map<string, PinDetails>();
  const response = await db.prepare(`WITH ${scope}, ${pinDetails()} SELECT * FROM pinned_views`)
    .bind(actor.userId, actor.workspaceId, JSON.stringify(pins)).all<PinDetails>();
  return new Map(response.results.map((row) => [row.key, row]));
}

function projectTabs(tabs: readonly StoredTab[], details: ReadonlyMap<string, PinDetails>): SidebarLayout {
  return { tabs: tabs.map(({ id, name, pins }) => {
    const resolved = pins.flatMap<SidebarViewPin>((pin) => {
      const view = details.get(pin.key);
      if (!view) return [];
      return [{
        id: pin.key,
        kind: pin.target.kind,
        databaseId: view.databaseId,
        databaseName: view.databaseName,
        viewId: view.viewId,
        viewType: view.viewType,
        name: view.name,
        ...(view.hostPageId !== null && { hostPageId: view.hostPageId }),
        ...(view.blockId !== null && { blockId: view.blockId }),
        ...(!view.previewAvailable && { previewAvailable: false }),
        ...(pin.label !== undefined && { label: pin.label }),
        ...(pin.itemLimit !== undefined && { itemLimit: pin.itemLimit }),
        ...(pin.hidePageIcon !== undefined && { hidePageIcon: pin.hidePageIcon }),
      }];
    });
    return { id, ...(name !== undefined && { name }), pins: resolved,
      ...(pins.length !== resolved.length && { pinCount: pins.length }) };
  }) };
}

export async function readSidebar(db: D1Database, actor: SidebarActor): Promise<SidebarLayout> {
  const targets = `(SELECT json_group_array(json(pin.value)) FROM sidebar_settings settings
    JOIN json_each(settings.tabsJson) tab JOIN json_each(tab.value,'$.pins') pin)`;
  const { results } = await db.prepare(`WITH ${scope}, ${storedLayout}, ${pinDetails(targets)}
    SELECT settings.*,view.* FROM sidebar_settings settings LEFT JOIN pinned_views view ON 1=1`)
    .bind(actor.userId, actor.workspaceId).all<SidebarSettingRow & PinDetails>();
  const settings = readSettings(results[0]);
  if (!settings) throw new SidebarError('forbidden');
  return projectTabs(settings.tabs, new Map(results.filter(({ key }) => key != null).map((row) => [row.key, row])));
}

function moveBefore<T>(list: T[], key: string, beforeKey: string | null, identify: (value: T) => string) {
  const index = list.findIndex((entry) => identify(entry) === key);
  if (index < 0) throw new SidebarError('notFound');
  if (key === beforeKey) return;
  const destination = beforeKey === null ? list.length : list.findIndex((entry) => identify(entry) === beforeKey);
  if (destination < 0) throw new SidebarError('notFound');
  const [entry] = list.splice(index, 1);
  list.splice(destination - (index < destination ? 1 : 0), 0, entry!);
}

function matchesTarget(left: SidebarPinTarget, right: SidebarPinTarget): boolean {
  return left.kind === 'database'
    ? right.kind === 'database' && left.databaseId === right.databaseId && left.viewId === right.viewId
    : right.kind === 'linked' && left.linkId === right.linkId;
}

interface PinWriteGuard { added?: StoredPin; replaced?: StoredPin }

async function applyChange(
  db: D1Database, actor: SidebarActor, tabs: StoredTab[], change: SidebarChange,
): Promise<PinWriteGuard> {
  if ('id' in change) {
    const tab = tabs.find(({ id }) => id === change.id);
    switch (change.type) {
      case 'tab.add':
        if (tab?.name === change.name) return {};
        if (tab) throw new SidebarError('conflict');
        if (tabs.length >= SIDEBAR_TAB_LIMIT) throw new SidebarError('tabLimit');
        tabs.push({ id: change.id, name: change.name, pins: [] });
        return {};
      case 'tab.delete':
        if (tab) tabs.splice(tabs.indexOf(tab), 1);
        return {};
      case 'tab.rename':
        if (!tab) throw new SidebarError('notFound');
        tab.name = change.name;
        return {};
      case 'tab.move':
        moveBefore(tabs, change.id, change.beforeId, (entry) => entry.id);
        return {};
    }
  }

  const tab = tabs.find(({ id }) => id === change.tabId);
  if (!tab) throw new SidebarError('notFound');
  if (change.type === 'pin.add') {
    const key = crypto.randomUUID();
    const available = await findPins(db, actor, [{ key, target: change.target }, ...tab.pins]);
    const view = available.get(key);
    if (!view?.previewAvailable || !canPinSidebarView({ type: view.viewType }, [])) throw new SidebarError('notFound');
    const alreadyPinned = tab.pins.some((pin) => matchesTarget(pin.target, change.target) &&
      pin.sourceId === view.databaseId && pin.sourceCreatedAt === view.sourceCreatedAt &&
      pin.hostId === (view.hostPageId ?? undefined) && pin.hostCreatedAt === (view.hostCreatedAt ?? undefined));
    if (alreadyPinned) return {};
    const added: StoredPin = {
      key, target: change.target, sourceId: view.databaseId, sourceCreatedAt: view.sourceCreatedAt,
      ...(view.hostPageId !== null && view.hostCreatedAt !== null && { hostId: view.hostPageId, hostCreatedAt: view.hostCreatedAt }),
    };
    const replaced = tab.pins.length >= SIDEBAR_PIN_LIMIT ? tab.pins.find((pin) => !available.has(pin.key)) : undefined;
    if (tab.pins.length >= SIDEBAR_PIN_LIMIT && !replaced) throw new SidebarError('pinLimit');
    if (replaced) tab.pins.splice(tab.pins.indexOf(replaced), 1);
    tab.pins.push(added);
    return { added, replaced };
  }

  const pin = tab.pins.find(({ key }) => key === change.pinId);
  if (change.type === 'pin.delete') {
    if (pin) tab.pins.splice(tab.pins.indexOf(pin), 1);
  } else if (change.type === 'pin.move') {
    moveBefore(tab.pins, change.pinId, change.beforeId, (entry) => entry.key);
  } else if (pin) {
    const { label, itemLimit, hidePageIcon } = change.patch;
    if (label === null) delete pin.label;
    else if (label !== undefined) pin.label = label;
    if (itemLimit === SIDEBAR_PIN_DEFAULT_ITEM_LIMIT) delete pin.itemLimit;
    else if (itemLimit !== undefined) pin.itemLimit = itemLimit;
    if (hidePageIcon) pin.hidePageIcon = true;
    else if (hidePageIcon === false) delete pin.hidePageIcon;
  } else {
    throw new SidebarError('notFound');
  }
  return {};
}

export async function changeSidebar(db: D1Database, actor: SidebarActor, change: SidebarChange): Promise<SidebarLayout> {
  // Compare-and-swap a bounded private layout. Each retry applies the operation
  // to the current order without replacing another session's changes.
  for (let attempt = 0; attempt < 8; attempt++) {
    const settings = readSettings(await settingsStatement(db, actor).first<SidebarSettingRow>());
    if (!settings) throw new SidebarError('forbidden');
    const previous = JSON.stringify(settings.tabs);
    const { added, replaced } = await applyChange(db, actor, settings.tabs, change);
    const next = JSON.stringify(settings.tabs);
    if (next === previous) return readSidebar(db, actor);
    const write = db.prepare(`WITH ${scope}${added ? `, ${pinDetails()}` : ''}
      INSERT INTO sidebar_layouts(user_id,workspace_id,revision,tabs_json)
      SELECT s.user_id,s.workspace_id,1,? FROM sidebar_scope s WHERE ${authorizedWorkspace}
        ${added ? 'AND EXISTS (SELECT 1 FROM pinned_views WHERE key=? AND previewAvailable=1)' : ''}
        ${replaced ? 'AND NOT EXISTS (SELECT 1 FROM pinned_views WHERE key=?)' : ''}
      ON CONFLICT(user_id,workspace_id) DO UPDATE SET revision=sidebar_layouts.revision+1,tabs_json=excluded.tabs_json
        WHERE sidebar_layouts.revision=?
      RETURNING revision`)
      .bind(actor.userId, actor.workspaceId, ...(added ? [JSON.stringify(replaced ? [added, replaced] : [added])] : []),
        next, ...(added ? [added.key] : []), ...(replaced ? [replaced.key] : []), settings.revision);
    if (await write.first()) return readSidebar(db, actor);
  }
  throw new SidebarError('conflict');
}
