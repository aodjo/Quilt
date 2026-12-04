import type { Page } from '../types';
import type { DbTemplateRepeat, DbTemplateRepeatSettings } from '../lib/database-recurrence';
import { pagePermissionRankQuery } from './permissions';

export interface StoredTemplateRepeat {
  page_id: string;
  template_id: string;
  actor_id: string;
  workspace_id: string | null;
  settings_json: string;
  version: string;
  next_run_at: number;
}

export const templateRepeatSlot = 'page_id=? AND template_id=? AND version=? AND next_run_at=?';

export function templateRepeatSlotValues(repeat: StoredTemplateRepeat) {
  return [repeat.page_id, repeat.template_id, repeat.version, repeat.next_run_at] as const;
}

// Use the same inherited visibility rules as the API, at the point of writing.
export const templateRepeatSourceGate = `EXISTS(
  SELECT 1 FROM pages_meta p JOIN users u ON u.id=?
  WHERE p.id=? AND p.workspace_id IS ? AND p.type='database' AND p.wrapped_key IS NULL
) AND COALESCE((${pagePermissionRankQuery(true)}),0)>=3`;

export function templateRepeatSourceValues(page: Page, actorId: string) {
  return [
    actorId, page.id, page.workspaceId ?? null, page.id, actorId, actorId, actorId, actorId,
  ] as const;
}

export async function getTemplateRepeat(db: D1Database, pageId: string, templateId: string) {
  return db.prepare('SELECT * FROM database_template_repeats WHERE page_id=? AND template_id=?')
    .bind(pageId, templateId)
    .first<StoredTemplateRepeat>();
}

export async function removeTemplateRepeatSlot(db: D1Database, repeat: StoredTemplateRepeat) {
  return db.prepare(`DELETE FROM database_template_repeats WHERE ${templateRepeatSlot}`)
    .bind(...templateRepeatSlotValues(repeat)).run();
}

export function projectTemplateRepeat(
  repeat: StoredTemplateRepeat | null,
  page: Page,
): DbTemplateRepeat | null {
  if (!repeat || repeat.workspace_id !== (page.workspaceId ?? null)) return null;
  return {
    settings: JSON.parse(repeat.settings_json) as DbTemplateRepeatSettings,
    nextRunAt: repeat.next_run_at,
  };
}
