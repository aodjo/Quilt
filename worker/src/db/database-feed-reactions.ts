import type { Page } from '../types';
import type { DatabaseFeedReaction } from '../lib/database-types';
import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery, permissionRank } from './permissions';

const emojiSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const emojiCore = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3)/u;
const emojiCharacters = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|[0-9#*\u200D\uFE0F\u20E3]|[\u{E0020}-\u{E007F}])+$/u;

export function isFeedReactionEmoji(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32 && emojiCore.test(value) &&
    emojiCharacters.test(value) && [...emojiSegmenter.segment(value)].length === 1;
}

const feedPageSource = `FROM pages_meta p JOIN pages_meta source
    ON source.id=p.parent_id AND source.workspace_id IS p.workspace_id AND source.type='database'`;
const feedPageIdentity = `p.id=? AND p.created_at=? AND p.workspace_id IS ? AND p.type='doc'
    AND p.wrapped_key IS NULL AND source.wrapped_key IS NULL`;

export async function readDatabaseFeedReactions(db: D1Database, page: Page, actorId: string) {
  const { results } = await db.prepare(`
    SELECT r.emoji, COUNT(*) AS count, MAX(r.user_id=?) AS reacted
    ${feedPageSource} JOIN database_feed_reactions r ON r.page_id=p.id
    WHERE ${feedPageIdentity} AND (${pagePermissionRankQuery(true, 'p.id')})>=?
    GROUP BY r.emoji
    ORDER BY MIN(r.created_at), r.emoji
  `).bind(actorId, page.id, page.createdAt, page.workspaceId ?? null,
    actorId, actorId, actorId, actorId, permissionRank('view'))
    .all<Omit<DatabaseFeedReaction, 'reacted'> & { reacted: number }>();
  return results.map(({ emoji, count, reacted }): DatabaseFeedReaction => ({ emoji, count, reacted: reacted === 1 }));
}

export async function setDatabaseFeedReaction(
  db: D1Database, page: Page, actorId: string, emoji: string, active: boolean,
) {
  const permittedPage = `${feedPageSource} WHERE ${feedPageIdentity}
    AND EXISTS(SELECT 1 FROM users WHERE id=?)
    AND (${pagePermissionRankQuery(true, 'p.id')})>=?
    AND NOT ${pageArchiveExistsSql('p.id')}`;
  const bindings = [page.id, page.createdAt, page.workspaceId ?? null, actorId,
    actorId, actorId, actorId, actorId, permissionRank('comment')];
  const [access] = await db.batch([
    db.prepare(`SELECT 1 ${permittedPage}`).bind(...bindings),
    active
      ? db.prepare(`INSERT INTO database_feed_reactions(page_id,emoji,user_id,created_at)
          SELECT p.id,?,?,? ${permittedPage} ON CONFLICT(page_id,emoji,user_id) DO NOTHING`)
        .bind(emoji, actorId, Date.now(), ...bindings)
      : db.prepare(`DELETE FROM database_feed_reactions WHERE page_id=? AND emoji=? AND user_id=?
          AND EXISTS(SELECT 1 ${permittedPage})`).bind(page.id, emoji, actorId, ...bindings),
  ]);
  return !!access?.results.length;
}
