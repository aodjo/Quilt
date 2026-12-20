import type { Participant } from '../lib/live-routing';
import { isBlockedIdentity } from '../lib/access-policy';
import type { Bindings } from '../types';
import { getSsoConfig, onboardingAdminEmail } from './config';
import { linkPermissionRankQuery, pagePermissionRankQuery, permissions, type PagePermission } from './permissions';
import type { Actor } from './live-documents';

export interface Member extends Actor {
  profileImage: string;
  permission: PagePermission;
  revision: number;
}

interface AccessRow {
  idx: number;
  revision: number;
  rank: number | null;
  linkRank: number | null;
  name: string;
  username: string;
  profileImage: string;
  email: string | null;
  emailVerified: number;
}

// One access query per broadcast regardless of the number of open sockets.
// Use socket indexes: two sessions of the same user can be revoked independently.
export async function liveMembers(env: Bindings, peers: Participant[]) {
  const members = new Map<number, Member>();
  const pageId = peers[0]?.pageId;
  if (!pageId) return members;
  const db = env.DB;
  const access = db.prepare(`
    WITH peers AS (
      SELECT key AS idx, value ->> '$.userId' AS uid, value ->> '$.sessionId' AS sid,
        value ->> '$.link' AS link FROM json_each(?)
    )
    SELECT peer.idx, content.updated_at AS revision, u.name, u.username, u.profile_image AS profileImage, u.email,
      u.email_verified AS emailVerified,
      CASE WHEN peer.link THEN (${linkPermissionRankQuery('target.id')}) END AS linkRank,
      CASE WHEN peer.sid IS NOT NULL THEN (${pagePermissionRankQuery(true, 'target.id', 'peer.uid')}) END AS rank
    FROM peers peer CROSS JOIN pages_meta target
    JOIN page_content content ON content.page_id=target.id AND content.type='doc'
    LEFT JOIN sessions s ON s.sid=peer.sid AND s.expires_at>?
    LEFT JOIN users u ON u.id=peer.uid AND u.id=(s.sess ->> '$.userId')
    WHERE target.id=? AND target.type='doc' AND COALESCE(target.wrapped_key,'')=''
      AND target.scope IN ('personal','team') AND (peer.sid IS NULL OR u.id IS NOT NULL)
  `).bind(JSON.stringify(peers), Date.now(), pageId).all<AccessRow>();
  const [{ results }, policy, admin] = await Promise.all([
    access, getSsoConfig(db), env.ADMIN_EMAIL?.trim() || onboardingAdminEmail(db),
  ]);
  for (const row of results) {
    const peer = peers[row.idx];
    if (!peer || peer.pageId !== pageId || (peer.link && !row.linkRank)) continue;
    const rank = peer.sessionId ? row.rank : row.linkRank;
    const permission = permissions[(rank ?? 0) - 1];
    if (!permission) continue;
    if (peer.sessionId) {
      if (isBlockedIdentity({ email: row.email, emailVerified: !!row.emailVerified }, policy, admin)) continue;
      members.set(row.idx, { revision: row.revision, id: peer.userId, name: row.name || row.username,
        username: row.username, profileImage: row.profileImage || '', permission });
    } else if (peer.link && peer.visitorName) {
      members.set(row.idx, { revision: row.revision, id: peer.userId, name: peer.visitorName,
        username: peer.visitorName, profileImage: '', permission });
    }
  }
  return members;
}
