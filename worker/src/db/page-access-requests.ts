import { nanoid } from 'nanoid';
import type { User } from '../types';
import { recordPageAccessRequestInbox, recordPageShareInbox } from './inbox';
import { pagePermissionRankQuery } from './permissions';
import { recordWorkspaceActivity, workspaceActivityActor } from './workspace-activity';

type RequestState = 'pending' | 'approved' | 'declined';
type ApprovalPermission = 'view' | 'comment' | 'edit';
export type PageAccessIntent = 'view' | 'edit';
export type PageAccessDecision = { status: 'approved'; permission?: ApprovalPermission } | { status: 'declined' };
export interface RequesterAccessStatus {
  status: RequestState | 'available' | 'accessible';
  requestId: string | null;
}

const DIRECT_REQUEST_TARGET = `target.workspace_id IS NOT NULL AND target.wrapped_key IS NULL
  AND (${pagePermissionRankQuery(false, 'target.id', 'target.owner_id')}) = 4`;
const CURRENT_REQUESTER_RANK = `COALESCE((${pagePermissionRankQuery(false, 'target.id', 'requester.id')}), 0)`;
const STORED_REQUESTER_RANK = `COALESCE((${pagePermissionRankQuery(false, 'req.page_id', 'req.requester_id')}), 0)`;

export async function getRequesterAccessStatus(
  db: D1Database,
  pageId: string,
  requesterId: string,
  intent: PageAccessIntent = 'view',
): Promise<RequesterAccessStatus | null> {
  const row = await db.prepare(`
    SELECT ${CURRENT_REQUESTER_RANK} AS rank,
      (${DIRECT_REQUEST_TARGET}) AS requestable, latest.id AS requestId, latest.status
    FROM pages_meta target JOIN users requester ON requester.id = ?
    LEFT JOIN page_access_requests latest ON latest.id = (
      SELECT req.id FROM page_access_requests req
      WHERE req.page_id = target.id AND req.requester_id = requester.id AND req.workspace_id = target.workspace_id
        AND req.requested_permission = ?
      ORDER BY req.rowid DESC LIMIT 1
    )
    WHERE target.id = ?
  `).bind(requesterId, intent, pageId).first<{
    rank: number; requestable: number | null; requestId: string | null; status: RequestState | null;
  }>();
  if (!row) return null;
  if (row.rank >= (intent === 'edit' ? 3 : 1))
    return { status: 'accessible', requestId: row.status === 'approved' ? row.requestId : null };
  if (row.requestable !== 1 || (intent === 'edit' && row.rank === 0)) return null;
  if (row.status === 'pending' || row.status === 'declined') return { status: row.status, requestId: row.requestId };
  return { status: 'available', requestId: null };
}

export async function requestPageAccess(
  db: D1Database,
  pageId: string,
  requester: User,
  message: string | null,
  intent: PageAccessIntent = 'view',
): Promise<RequesterAccessStatus | null> {
  const requestId = nanoid();
  const eligibleRank = intent === 'edit' ? 'BETWEEN 1 AND 2' : '= 0';
  await db.batch([
    db.prepare(`
      INSERT INTO page_access_requests (id, page_id, workspace_id, requester_id, manager_id, requester_name,
        message, status, requested_permission, created_at)
      SELECT ?, target.id, target.workspace_id, requester.id, target.owner_id, ?, ?, 'pending', ?, ?
      FROM pages_meta target JOIN users requester ON requester.id = ?
      WHERE target.id = ? AND ${DIRECT_REQUEST_TARGET} AND target.owner_id <> requester.id
        AND ${CURRENT_REQUESTER_RANK} ${eligibleRank}
      ON CONFLICT (page_id, requester_id, requested_permission) WHERE status = 'pending' DO NOTHING
    `).bind(requestId, requester.name || requester.username, message, intent, Date.now(), requester.id, pageId),
    recordPageAccessRequestInbox(db, requestId),
  ]);
  return getRequesterAccessStatus(db, pageId, requester.id, intent);
}

const MANAGED_REQUEST = `req.id = ? AND req.workspace_id = ?
  AND EXISTS (SELECT 1 FROM pages_meta target WHERE target.id = req.page_id
    AND target.workspace_id = req.workspace_id AND target.wrapped_key IS NULL)
  AND (${pagePermissionRankQuery(false, 'req.page_id')}) = 4`;

export async function decidePageAccessRequest(
  db: D1Database,
  requestId: string,
  workspaceId: string,
  actor: User,
  decision: PageAccessDecision,
): Promise<'approved' | 'declined' | 'conflict' | 'invalid' | null> {
  const scope = [requestId, workspaceId, actor.id, actor.id, actor.id, actor.id];
  const read = () => db.prepare(`
    SELECT req.page_id, req.requester_id, req.status, req.approved_permission, req.requested_permission
    FROM page_access_requests req WHERE ${MANAGED_REQUEST}
  `).bind(...scope).first<{
    page_id: string; requester_id: string; status: RequestState;
    approved_permission: ApprovalPermission | null; requested_permission: PageAccessIntent;
  }>();
  const requested = await read();
  if (!requested) return null;

  const editing = requested.requested_permission === 'edit' && decision.status === 'approved';
  if (editing && decision.permission !== undefined && decision.permission !== 'edit') return 'invalid';
  const permission = decision.status === 'approved' ? decision.permission ?? requested.requested_permission : null;
  const settled = (row: typeof requested): 'approved' | 'declined' | 'conflict' =>
    row.status === decision.status && row.approved_permission === permission ? decision.status : 'conflict';
  if (requested.status !== 'pending') return settled(requested);

  const statements: D1PreparedStatement[] = [];
  const now = Date.now();
  const actorName = actor.name || actor.username;
  const editUpgrade = editing ? `AND ${STORED_REQUESTER_RANK} BETWEEN 1 AND 2` : '';
  const sharingActivity = () => recordWorkspaceActivity(db, {
    ...workspaceActivityActor(actor), pageId: requested.page_id, kind: 'pageSharingChanged', createdAt: now, requireChange: true,
  });
  if (editing) {
    // Check the previous effective role before this decision changes it in the same batch.
    statements.push(db.prepare(`
      INSERT INTO comment_inbox (id, recipient_id, workspace_id, page_id, kind, access_request_id, created_at)
      SELECT lower(hex(randomblob(16))), req.requester_id, req.workspace_id, req.page_id, 'pageEditAccessGranted', req.id, ?
      FROM page_access_requests req WHERE ${MANAGED_REQUEST} AND req.status = 'pending' ${editUpgrade}
      ON CONFLICT (access_request_id, kind) DO NOTHING
    `).bind(now, ...scope));
    statements.push(sharingActivity());
  }
  if (permission) {
    // Preserve an intervening direct share while honoring approval of a stronger role.
    statements.push(db.prepare(`
      UPDATE page_permissions AS grant SET permission = ?
      WHERE ((grant.permission = 'view' AND ? IN ('comment', 'edit')) OR (grant.permission = 'comment' AND ? = 'edit'))
        AND EXISTS (SELECT 1 FROM page_access_requests req WHERE ${MANAGED_REQUEST} AND req.status = 'pending' ${editUpgrade}
          AND req.page_id = grant.page_id AND req.requester_id = grant.user_id)
    `).bind(permission, permission, permission, ...scope));
    if (!editing) statements.push(sharingActivity());
  }
  const decisionIndex = statements.length;
  statements.push(db.prepare(`
    UPDATE page_access_requests AS req SET status = ?, decided_at = ?, decided_by = ?, decided_by_name = ?, approved_permission = ?
    WHERE ${MANAGED_REQUEST} AND req.status = 'pending' ${editing ? `AND ${STORED_REQUESTER_RANK} >= 1` : ''}
  `).bind(decision.status, now, actor.id, actorName, permission, ...scope));
  if (permission) {
    statements.push(db.prepare(`
      INSERT INTO page_permissions (page_id, user_id, permission, granted_by, created_at)
      SELECT req.page_id, req.requester_id, req.approved_permission, req.decided_by, req.decided_at
      FROM page_access_requests req WHERE req.id = ? AND req.status = 'approved' AND changes() = 1 ${editUpgrade}
      ON CONFLICT (page_id, user_id) DO NOTHING
    `).bind(requestId));
    if (!editing) statements.push(
      recordPageShareInbox(db, requested.page_id, requested.requester_id, actor.id, actorName, null),
      sharingActivity(),
    );
  }
  const updated = (await db.batch(statements))[decisionIndex];
  if (Number(updated?.meta.changes) === 1) return decision.status;
  const current = await read();
  return current ? settled(current) : null;
}
