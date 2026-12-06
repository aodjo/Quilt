import type { Page } from '../types';
import { DATABASE_CALENDAR_DAY_MS, databaseInstantAtWallTime, databaseWallTimeAt, databaseZoneClock } from '../lib/database-date';
import type { AccountPageViewMode, PageAnalytics, PageAnalyticsPeriod, PageAnalyticsPerson,
  PageAnalyticsPoint, PageViewMode, PageViewPreference, WorkspacePageAnalyticsPolicy } from '../lib/page-analytics-types';
import { linkPermissionRankQuery, pagePermissionRankQuery, permissionRank } from './permissions';

const dayMs = DATABASE_CALENDAR_DAY_MS;
const pageIdentity = 'p.id=? AND p.created_at=? AND p.workspace_id IS ? AND p.wrapped_key IS NULL';
const analyticsEnabled = 'NOT EXISTS(SELECT 1 FROM workspaces w WHERE w.id=p.workspace_id AND w.page_analytics_enabled=0)';
export type DeliveredPage =
  | { kind: 'link'; id: string }
  | { kind: 'publication'; slug: string; rowId?: string };
type PageViewActor = { accountId: string } | { visitorId: string };

// A row can be opened from a frozen publication only if its body was included.
const publishedRow = `JOIN json_each(CASE WHEN json_valid(published.content)
    THEN published.content END, '$.rows') AS item
  JOIN json_each(CASE WHEN json_valid(published.content)
    THEN published.content END, '$.publishedRowLayout.bodies') AS body
    ON body.key=(item.value ->> '$.id')`;

export async function deliveredPublicationPageId(db: D1Database, source: Extract<DeliveredPage, { kind: 'publication' }>) {
  if (source.rowId === undefined)
    return db.prepare('SELECT page_id FROM published_pages WHERE slug=?').bind(source.slug).first<string>('page_id');
  return db.prepare(`SELECT item.value ->> '$.pageId' AS page_id
    FROM published_pages published ${publishedRow} WHERE published.slug=? AND body.key=?`)
    .bind(source.slug, source.rowId).first<string>('page_id');
}

function viewAccess(accountId: string | null, delivery?: DeliveredPage) {
  if (!delivery) return {
    sql: `(${pagePermissionRankQuery(true, 'p.id')})>=?`,
    bindings: [accountId, accountId, accountId, accountId, permissionRank('view')],
  };
  if (delivery.kind === 'link') return {
    sql: `p.id=? AND (${linkPermissionRankQuery('p.id')})>=?`,
    bindings: [delivery.id, permissionRank('view')],
  };
  if (delivery.rowId === undefined) return {
    sql: 'EXISTS(SELECT 1 FROM published_pages WHERE slug=? AND page_id=p.id)',
    bindings: [delivery.slug],
  };
  return {
    sql: `p.type='doc' AND EXISTS(SELECT 1 FROM published_pages published
      JOIN pages_meta root ON root.id=published.page_id AND root.id=p.parent_id
        AND root.workspace_id IS p.workspace_id AND root.type='database' AND root.wrapped_key IS NULL
      ${publishedRow}
      WHERE published.slug=? AND body.key=? AND (item.value ->> '$.pageId')=p.id)`,
    bindings: [delivery.slug, delivery.rowId],
  };
}

function pageBindings(page: Page, actorId: string, minimum: 'view' | 'edit') {
  return [page.id, page.createdAt, page.workspaceId ?? null, actorId, actorId, actorId, actorId, permissionRank(minimum)];
}

export async function readAccountPageViewMode(db: D1Database, actorId: string): Promise<AccountPageViewMode> {
  return await db.prepare('SELECT mode FROM account_page_view_preferences WHERE user_id=?')
    .bind(actorId).first<AccountPageViewMode>('mode') ?? 'anonymous';
}

export async function setAccountPageViewMode(db: D1Database, actorId: string, mode: AccountPageViewMode) {
  await db.prepare(`INSERT INTO account_page_view_preferences(user_id,mode) VALUES (?,?)
    ON CONFLICT(user_id) DO UPDATE SET mode=excluded.mode`).bind(actorId, mode).run();
}

export async function readWorkspacePageAnalytics(db: D1Database, workspaceId: string): Promise<WorkspacePageAnalyticsPolicy | null> {
  const row = await db.prepare('SELECT page_analytics_enabled AS enabled FROM workspaces WHERE id=?')
    .bind(workspaceId).first<{ enabled: number }>();
  return row ? { enabled: row.enabled === 1 } : null;
}

export async function setWorkspacePageAnalytics(
  db: D1Database, workspaceId: string, actorId: string, enabled: boolean,
): Promise<WorkspacePageAnalyticsPolicy | null> {
  const row = await db.prepare(`UPDATE workspaces SET page_analytics_enabled=? WHERE id=?
    AND EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=workspaces.id AND user_id=? AND role='owner')
    RETURNING page_analytics_enabled AS enabled`).bind(Number(enabled), workspaceId, actorId).first<{ enabled: number }>();
  return row ? { enabled: row.enabled === 1 } : null;
}

export async function readPageViewPreference(db: D1Database, page: Page, actorId: string): Promise<PageViewPreference | null> {
  const preference = await db.prepare(`SELECT COALESCE(account.mode,'anonymous') AS accountMode,
      COALESCE(pref.mode,'default') AS pageMode, ${analyticsEnabled} AS workspaceEnabled
    FROM pages_meta p
    LEFT JOIN account_page_view_preferences account ON account.user_id=?
    LEFT JOIN page_view_preferences pref ON pref.user_id=? AND pref.page_id=p.id AND pref.page_created_at=p.created_at
    WHERE ${pageIdentity} AND (${pagePermissionRankQuery(true, 'p.id')})>=?`)
    .bind(actorId, actorId, ...pageBindings(page, actorId, 'view'))
    .first<Omit<PageViewPreference, 'workspaceEnabled'> & { workspaceEnabled: number }>();
  return preference ? { ...preference, workspaceEnabled: preference.workspaceEnabled === 1 } : null;
}

export async function setPageViewMode(db: D1Database, page: Page, actorId: string, mode: PageViewMode) {
  const target = `FROM pages_meta p WHERE ${pageIdentity} AND (${pagePermissionRankQuery(true, 'p.id')})>=?`;
  const check = db.prepare(`SELECT 1 ${target}`).bind(...pageBindings(page, actorId, 'view'));
  const write = mode === 'default'
    ? db.prepare(`DELETE FROM page_view_preferences WHERE page_id=? AND page_created_at=? AND user_id=?
        AND EXISTS(SELECT 1 ${target})`).bind(page.id, page.createdAt, actorId, ...pageBindings(page, actorId, 'view'))
    : db.prepare(`INSERT INTO page_view_preferences(page_id,page_created_at,user_id,mode)
        SELECT p.id,p.created_at,?,? ${target}
        ON CONFLICT(page_id,page_created_at,user_id) DO UPDATE SET mode=excluded.mode`)
      .bind(actorId, mode, ...pageBindings(page, actorId, 'view'));
  const [allowed] = await db.batch([check, write]);
  return !!allowed?.results.length;
}

export async function recordPageView(
  db: D1Database, page: Page, actor: PageViewActor, secret: string, eventId: string, delivery?: DeliveredPage,
) {
  const accountId = 'accountId' in actor ? actor.accountId : null;
  const principal = 'accountId' in actor ? ['page-view', actor.accountId] : ['public-page-view', actor.visitorId];
  const access = viewAccess(accountId, delivery);
  // Keep identities scoped to a page generation. The account namespace stays stable across delivery surfaces.
  const encoder = new TextEncoder();
  const signingKey = await crypto.subtle.importKey('raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const anonymousKey = await crypto.subtle.sign('HMAC', signingKey,
    encoder.encode(JSON.stringify([principal[0], page.id, page.createdAt, principal[1]])));
  const key = Array.from(new Uint8Array(anonymousKey), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const result = await db.prepare(`INSERT INTO page_view_events
      (page_id,page_created_at,event_id,viewed_at,viewer_key,viewer_id)
    SELECT p.id,p.created_at,?,?,?,CASE WHEN COALESCE(pref.mode,account.mode)='record' THEN ? END
    FROM pages_meta p
    LEFT JOIN account_page_view_preferences account ON account.user_id=?
    LEFT JOIN page_view_preferences pref ON pref.user_id=? AND pref.page_id=p.id AND pref.page_created_at=p.created_at
    WHERE ${pageIdentity} AND ${access.sql} AND ${analyticsEnabled}
      AND COALESCE(account.mode,'anonymous')<>'off' AND COALESCE(pref.mode,'record')<>'off'
    ON CONFLICT(page_id,page_created_at,event_id) DO NOTHING`)
    .bind(eventId, Date.now(), key, accountId, accountId, accountId,
      page.id, page.createdAt, page.workspaceId ?? null, ...access.bindings).run();
  return Number(result.meta.changes) > 0;
}

export async function readPageAnalytics(
  db: D1Database, page: Page, actorId: string, period: PageAnalyticsPeriod, requestedZone: string | null, now = Date.now(),
): Promise<PageAnalytics | null> {
  let clock = databaseZoneClock('UTC');
  if (requestedZone && requestedZone.length < 100) {
    try { clock = databaseZoneClock(requestedZone); } catch { /* Retain UTC for unrecognized zones. */ }
  }
  const today = Math.floor(databaseWallTimeAt(clock, now) / dayMs) * dayMs;
  const days = Array.from({ length: period }, (_, index) => {
    const wallTime = today - (period - 1 - index) * dayMs;
    return [new Date(wallTime).toISOString().slice(0, 10), databaseInstantAtWallTime(clock, wallTime),
      databaseInstantAtWallTime(clock, wallTime + dayMs)];
  });
  const target = `WITH target AS (
    SELECT p.id,p.created_at FROM pages_meta p WHERE ${pageIdentity} AND ${analyticsEnabled}
      AND (${pagePermissionRankQuery(false, 'p.id')})>=?
  )`;
  const binds = pageBindings(page, actorId, 'edit');
  const eventTarget = 'v.page_id=p.id AND v.page_created_at=p.created_at';
  const periodTarget = `${eventTarget} AND v.viewed_at>=? AND v.viewed_at<=?`;
  const start = days[0]![1]!;
  const [total, daily, viewers, attribution] = await db.batch([
    db.prepare(`${target} SELECT COUNT(v.event_id) AS views, COUNT(DISTINCT v.viewer_key) AS uniqueViewers
      FROM target p LEFT JOIN page_view_events v ON ${periodTarget} GROUP BY p.id`).bind(...binds, start, now),
    db.prepare(`${target} SELECT d.value ->> '$[0]' AS date, COUNT(v.event_id) AS views,
        COUNT(DISTINCT v.viewer_key) AS uniqueViewers
      FROM target p CROSS JOIN json_each(?) d LEFT JOIN page_view_events v ON ${eventTarget}
        AND v.viewed_at >= (d.value ->> '$[1]') AND v.viewed_at < (d.value ->> '$[2]') AND v.viewed_at<=?
      GROUP BY d.key ORDER BY d.key`).bind(...binds, JSON.stringify(days), now),
    db.prepare(`${target} SELECT u.id, COALESCE(NULLIF(u.name,''),u.username) AS name, MAX(v.viewed_at) AS at
      FROM target p JOIN page_view_events v ON ${periodTarget} JOIN users u ON u.id=v.viewer_id
      GROUP BY u.id ORDER BY at DESC, u.id`).bind(...binds, start, now),
    db.prepare(`${target} SELECT 'creator' AS role,u.id,COALESCE(NULLIF(u.name,''),u.username) AS name,p.created_at AS at
      FROM target p JOIN page_creators creator ON creator.page_id=p.id AND creator.page_created_at=p.created_at
        JOIN users u ON u.id=creator.user_id
      UNION ALL
      SELECT 'editor' AS role,u.id,COALESCE(NULLIF(u.name,''),u.username) AS name,editor.edited_at AS at
      FROM target p JOIN page_last_editors editor ON editor.page_id=p.id JOIN users u ON u.id=editor.user_id`).bind(...binds),
  ]);
  const overall = total?.results[0] as PageAnalyticsPoint | undefined;
  if (!overall) return null;
  const people = attribution?.results as (PageAnalyticsPerson & { role: 'creator' | 'editor' })[] | undefined;
  return {
    ...overall, days: (daily?.results ?? []) as PageAnalytics['days'], viewers: (viewers?.results ?? []) as PageAnalyticsPerson[],
    createdBy: people?.find(({ role }) => role === 'creator'),
    lastEditedBy: people?.find(({ role }) => role === 'editor'),
  };
}

export async function prunePageAnalytics(db: D1Database, now: number) {
  await db.prepare(`DELETE FROM page_view_events WHERE rowid IN (
    SELECT rowid FROM page_view_events WHERE viewed_at<? ORDER BY viewed_at LIMIT 10000
  )`).bind(now - 365 * dayMs).run();
}
