import type { LibraryPreferences, LibraryResult, LibraryVisit } from '../lib/library-types';
import { pagePermissionRankQuery } from './permissions';
import { parseJsonSafe } from './util';

const recentLimit = 100;

export function parseLibraryPreferences(raw: unknown): LibraryPreferences | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const fields = raw as Record<string, unknown>;
  if (Object.keys(fields).some((key) => key !== 'sidebarSections' && key !== 'favoriteLimit')) return null;
  const { sidebarSections, favoriteLimit } = fields;
  const patch: LibraryPreferences = {};
  if (sidebarSections !== undefined) {
    if (!sidebarSections || typeof sidebarSections !== 'object' || Array.isArray(sidebarSections)) return null;
    const sections: NonNullable<LibraryPreferences['sidebarSections']> = {};
    for (const [section, visible] of Object.entries(sidebarSections)) {
      if (typeof visible !== 'boolean' || (section !== 'teamspaces' && section !== 'favorites' &&
          section !== 'shared' && section !== 'private')) return null;
      sections[section] = visible;
    }
    patch.sidebarSections = sections;
  }
  if (favoriteLimit !== undefined) {
    if (typeof favoriteLimit !== 'number' || !Number.isInteger(favoriteLimit) || favoriteLimit < 0 || favoriteLimit > 100) return null;
    patch.favoriteLimit = favoriteLimit;
  }
  return patch;
}

const settingsScope = `WITH library_scope(user_id,workspace_id) AS (VALUES (?,?))`;
const mayUseWorkspace = `(EXISTS(SELECT 1 FROM workspace_members m
  WHERE m.workspace_id=s.workspace_id AND m.user_id=s.user_id)
  OR EXISTS(SELECT 1 FROM page_permissions permission JOIN pages_meta p ON p.id=permission.page_id
    WHERE p.workspace_id=s.workspace_id AND p.scope IN ('personal','team') AND permission.user_id=s.user_id))`;
const canDiscoverPage = (page: string, actor: string) => `(${pagePermissionRankQuery(false, page, actor)})>0`;

const parseSavedPreferences = (value: string) => parseLibraryPreferences(parseJsonSafe<unknown>(value, null)) ?? {};

export async function readLibrary(db: D1Database, userId: string, workspaceId: string): Promise<LibraryResult | null> {
  const [prefs, visits] = await db.batch<{ json?: string } & Partial<LibraryVisit>>([
    db.prepare(`${settingsScope} SELECT COALESCE(preferences.preferences_json,'{}') AS json
      FROM library_scope s LEFT JOIN library_preferences preferences
      ON preferences.user_id=s.user_id AND preferences.workspace_id=s.workspace_id WHERE ${mayUseWorkspace}`)
      .bind(userId, workspaceId),
    db.prepare(`SELECT p.id,visit.visited_at AS at FROM library_visits visit JOIN pages_meta p
      ON p.id=visit.page_id AND p.workspace_id=visit.workspace_id AND p.created_at=visit.page_created_at
      WHERE visit.user_id=? AND visit.workspace_id=? AND p.scope IN ('personal','team') AND ${canDiscoverPage('p.id', 'visit.user_id')}
      ORDER BY visit.visited_at DESC,visit.page_id LIMIT ?`).bind(userId, workspaceId, recentLimit),
  ]);
  const json = prefs?.results[0]?.json;
  if (json === undefined) return null;
  return {
    preferences: parseSavedPreferences(json),
    recent: visits?.results.flatMap(({ id, at }) => id && at !== undefined ? [{ id, at }] : []) ?? [],
  };
}

/** Merge per-field and per-section values in the database, including explicit false. */
export async function patchLibraryPreferences(
  db: D1Database, userId: string, workspaceId: string, patch: LibraryPreferences,
): Promise<LibraryPreferences | null> {
  const settings = parseLibraryPreferences(patch);
  if (!settings) throw new RangeError('Invalid Library preferences');
  const row = await db.prepare(`${settingsScope}
    INSERT INTO library_preferences(user_id,workspace_id,preferences_json)
    SELECT s.user_id,s.workspace_id,? FROM library_scope s WHERE ${mayUseWorkspace}
    ON CONFLICT(user_id,workspace_id) DO UPDATE SET
      preferences_json=json_patch(library_preferences.preferences_json,excluded.preferences_json)
    RETURNING preferences_json AS json`).bind(userId, workspaceId, JSON.stringify(settings)).first<{ json: string }>();
  return row ? parseSavedPreferences(row.json) : null;
}

export async function recordLibraryVisit(db: D1Database, userId: string, workspaceId: string, pageId: string): Promise<boolean> {
  const [write] = await db.batch([
    db.prepare(`${settingsScope}
      INSERT INTO library_visits(user_id,workspace_id,page_id,page_created_at,visited_at)
      SELECT s.user_id,s.workspace_id,p.id,p.created_at,
        MAX(?,COALESCE((SELECT MAX(visited_at)+1 FROM library_visits newest
          WHERE newest.user_id=s.user_id AND newest.workspace_id=s.workspace_id),0))
      FROM pages_meta p JOIN library_scope s ON p.workspace_id=s.workspace_id
      WHERE p.id=? AND p.scope IN ('personal','team') AND ${canDiscoverPage('p.id', 's.user_id')}
      ON CONFLICT(user_id,workspace_id,page_id) DO UPDATE SET page_created_at=excluded.page_created_at,
        visited_at=excluded.visited_at`)
      .bind(userId, workspaceId, Date.now(), pageId),
    db.prepare(`DELETE FROM library_visits WHERE user_id=? AND workspace_id=? AND changes()=1
      AND page_id IN(SELECT page_id FROM library_visits WHERE user_id=? AND workspace_id=?
        ORDER BY visited_at DESC,page_id LIMIT -1 OFFSET ?)`)
      .bind(userId, workspaceId, userId, workspaceId, recentLimit),
  ]);
  return !!write?.meta.changes;
}

export async function removeLibraryFavorites(db: D1Database, userId: string, workspaceId: string, ids: readonly string[]): Promise<string[]> {
  const exactScope = "p.workspace_id=? AND p.scope IN ('personal','team')";
  const [_, current] = await db.batch<{ id: string }>([
    db.prepare(`DELETE FROM favorites AS f WHERE f.user_id=? AND f.page_id IN (
      SELECT p.id FROM pages_meta p JOIN json_each(?) wanted ON wanted.value=p.id
      WHERE ${exactScope} AND ${canDiscoverPage('p.id', 'f.user_id')})`)
      .bind(userId, JSON.stringify(ids), workspaceId),
    db.prepare(`SELECT p.id FROM favorites f JOIN pages_meta p ON p.id=f.page_id
      WHERE f.user_id=? AND ${exactScope} AND ${canDiscoverPage('p.id', 'f.user_id')}
      ORDER BY f.position,f.created_at,p.id`).bind(userId, workspaceId),
  ]);
  return current?.results.map(({ id }) => id) ?? [];
}

export async function addLibraryFavorites(db: D1Database, userId: string, workspaceId: string, ids: readonly string[]) {
  await db.prepare(`${settingsScope}, eligible AS (
    SELECT p.id,CAST(wanted.key AS INTEGER) AS position,s.user_id FROM library_scope s
    JOIN json_each(?) wanted JOIN pages_meta p ON p.id=wanted.value AND p.workspace_id=s.workspace_id
    WHERE p.scope IN ('personal','team') AND ${canDiscoverPage('p.id', 's.user_id')}
      AND NOT EXISTS(SELECT 1 FROM favorites saved WHERE saved.user_id=s.user_id AND saved.page_id=p.id)
  ), position_base AS (SELECT COALESCE(MAX(position),-1) AS last FROM favorites JOIN library_scope s USING(user_id))
  INSERT OR IGNORE INTO favorites(user_id,page_id,position,created_at)
  SELECT eligible.user_id,eligible.id,position_base.last+ROW_NUMBER() OVER (ORDER BY eligible.position),? FROM eligible CROSS JOIN position_base`)
    .bind(userId, workspaceId, JSON.stringify(ids), Date.now()).run();
}

export async function removeLibraryVisits(db: D1Database, userId: string, workspaceId: string, ids: readonly string[]) {
  await db.prepare('DELETE FROM library_visits WHERE user_id=? AND workspace_id=? AND page_id IN (SELECT value FROM json_each(?))')
    .bind(userId, workspaceId, JSON.stringify(ids)).run();
}
