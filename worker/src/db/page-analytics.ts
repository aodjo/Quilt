import type { Page } from '../types';
import { DATABASE_CALENDAR_DAY_MS, databaseInstantAtWallTime, databaseWallTimeAt, databaseZoneClock } from '../lib/database-date';
import type { AccountPageViewMode, PageAnalytics, PageAnalyticsPeriod, PageAnalyticsPerson,
  PageAnalyticsPoint, PageViewMode, PageViewPreference } from '../lib/page-analytics-types';
import { pagePermissionRankQuery, permissionRank } from './permissions';

const dayMs = DATABASE_CALENDAR_DAY_MS;
const pageIdentity = 'p.id=? AND p.created_at=? AND p.workspace_id IS ? AND p.wrapped_key IS NULL';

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

export async function readPageViewPreference(db: D1Database, page: Page, actorId: string): Promise<PageViewPreference | null> {
  return db.prepare(`SELECT COALESCE(account.mode,'anonymous') AS accountMode,
      COALESCE(pref.mode,'default') AS pageMode
    FROM pages_meta p
    LEFT JOIN account_page_view_preferences account ON account.user_id=?
    LEFT JOIN page_view_preferences pref ON pref.user_id=? AND pref.page_id=p.id AND pref.page_created_at=p.created_at
    WHERE ${pageIdentity} AND (${pagePermissionRankQuery(true, 'p.id')})>=?`)
    .bind(actorId, actorId, ...pageBindings(page, actorId, 'view')).first<PageViewPreference>();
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
  db: D1Database, page: Page, actorId: string, secret: string, eventId: string, now = Date.now(),
) {
  // Anonymous views share a key per account and page generation without exposing the account ID.
  const encoder = new TextEncoder();
  const signingKey = await crypto.subtle.importKey('raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const anonymousKey = await crypto.subtle.sign('HMAC', signingKey,
    encoder.encode(JSON.stringify(['page-view', page.id, page.createdAt, actorId])));
  const key = Array.from(new Uint8Array(anonymousKey), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const result = await db.prepare(`INSERT INTO page_view_events
      (page_id,page_created_at,event_id,viewed_at,viewer_key,viewer_id)
    SELECT p.id,p.created_at,?,?,?,CASE WHEN COALESCE(pref.mode,account.mode)='record' THEN ? END
    FROM pages_meta p
    LEFT JOIN account_page_view_preferences account ON account.user_id=?
    LEFT JOIN page_view_preferences pref ON pref.user_id=? AND pref.page_id=p.id AND pref.page_created_at=p.created_at
    WHERE ${pageIdentity} AND (${pagePermissionRankQuery(true, 'p.id')})>=?
      AND COALESCE(account.mode,'anonymous')<>'off' AND COALESCE(pref.mode,'record')<>'off'
    ON CONFLICT(page_id,page_created_at,event_id) DO NOTHING`)
    .bind(eventId, now, key, actorId, actorId, actorId, ...pageBindings(page, actorId, 'view')).run();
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
    SELECT p.id,p.created_at FROM pages_meta p WHERE ${pageIdentity}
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
