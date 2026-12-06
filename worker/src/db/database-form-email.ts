import type { Page } from '../types';
import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery, permissionRank } from './permissions';

export interface FormEmailCopy {
  rowId: string;
  subject: string;
  body: string;
}

const subscriptionScope = 'database_id=? AND database_created_at=? AND view_id=? AND user_id=?';

export async function hasFormEmailSubscription(db: D1Database, page: Page, viewId: string, actorId: string) {
  return !!await db.prepare(`SELECT 1 FROM database_form_email_subscriptions WHERE ${subscriptionScope}`)
    .bind(page.id, page.createdAt, viewId, actorId).first();
}

export function removeFormEmailSubscription(db: D1Database, page: Page, viewId: string, actorId: string) {
  return db.prepare(`DELETE FROM database_form_email_subscriptions WHERE ${subscriptionScope}`)
    .bind(page.id, page.createdAt, viewId, actorId).run();
}

export async function addFormEmailSubscription(db: D1Database, page: Page, viewId: string, actorId: string, expectedContent: string) {
  const result = await db.prepare(`INSERT INTO database_form_email_subscriptions(id,database_id,database_created_at,view_id,user_id)
    SELECT ?,p.id,p.created_at,?,account.id FROM pages_meta p JOIN page_content body ON body.page_id=p.id
    JOIN users account ON account.id=? AND account.email_verified=1 AND NULLIF(account.email,'') IS NOT NULL
    WHERE p.id=? AND p.created_at=? AND p.type='database' AND NULLIF(p.wrapped_key,'') IS NULL
      AND body.content=? AND NOT ${pageArchiveExistsSql('p.id')}
      AND COALESCE((${pagePermissionRankQuery(false, 'p.id', 'account.id')}),0)>=?
    ON CONFLICT(database_id,database_created_at,view_id,user_id) DO UPDATE SET id=database_form_email_subscriptions.id
    RETURNING id`)
    .bind(crypto.randomUUID(), viewId, actorId, page.id, page.createdAt, expectedContent, permissionRank('edit')).first();
  return !!result;
}

export function recordFormEmailCopies(
  db: D1Database, page: Page, viewId: string, token: string, now: number, copy: FormEmailCopy,
) {
  return db.prepare(`INSERT INTO database_form_email_outbox(id,subscription_id,recipient,subject,body,created_at,next_attempt_at)
    SELECT subscription.id || '/' || ?,subscription.id,recipient.email,?,?,?,?
    FROM database_form_email_subscriptions subscription JOIN users recipient ON recipient.id=subscription.user_id
    WHERE subscription.database_id=? AND subscription.database_created_at=? AND subscription.view_id=?
      AND recipient.email_verified=1 AND NULLIF(recipient.email,'') IS NOT NULL
      AND COALESCE((${pagePermissionRankQuery(false, 'subscription.database_id', 'recipient.id')}),0)>=?
      AND EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)
    ON CONFLICT(id) DO NOTHING`)
    .bind(copy.rowId, copy.subject, copy.body, now, now, page.id, page.createdAt, viewId, permissionRank('edit'), page.id, token);
}

export interface PendingFormEmail {
  id: string;
  recipient: string;
  subject: string;
  body: string;
}

export async function claimFormEmailCopies(db: D1Database, now: number, expiresBefore: number) {
  await db.prepare('DELETE FROM database_form_email_outbox WHERE created_at<=?').bind(expiresBefore).run();
  const { results } = await db.prepare(`UPDATE database_form_email_outbox SET next_attempt_at=?
    WHERE id IN (SELECT id FROM database_form_email_outbox WHERE next_attempt_at<=? ORDER BY next_attempt_at,created_at,id LIMIT 12)
    RETURNING id,recipient,subject,body`).bind(now + 120_000, now).all<PendingFormEmail>();
  return results;
}

export async function canSendFormEmailCopy(db: D1Database, id: string) {
  return !!await db.prepare(`SELECT 1 FROM database_form_email_outbox item
    JOIN database_form_email_subscriptions subscription ON subscription.id=item.subscription_id
    JOIN users recipient ON recipient.id=subscription.user_id AND recipient.email=item.recipient AND recipient.email_verified=1
    JOIN pages_meta page ON page.id=subscription.database_id AND page.created_at=subscription.database_created_at
    WHERE item.id=? AND page.type='database' AND NULLIF(page.wrapped_key,'') IS NULL
      AND NOT ${pageArchiveExistsSql('page.id')}
      AND COALESCE((${pagePermissionRankQuery(false, 'page.id', 'recipient.id')}),0)>=?`)
    .bind(id, permissionRank('edit')).first();
}

export function removeFormEmailCopy(db: D1Database, id: string) {
  return db.prepare('DELETE FROM database_form_email_outbox WHERE id=?').bind(id).run();
}
