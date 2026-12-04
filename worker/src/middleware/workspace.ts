import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../types';
import { workspaceRole } from '../db/workspaces';
import { canBrowseWorkspace } from '../db/permissions';

export const selectWorkspace: MiddlewareHandler<AppEnv> = async (c, next) => {
  // Workspace discovery and invitations must work even after access to the
  // previously selected workspace was revoked. A request may target a page in another workspace.
  if (
    c.req.path.startsWith('/api/workspaces') ||
    c.req.path.startsWith('/api/workspace-invitations') ||
    /^\/api\/pages\/[^/]+\/access-request$/.test(c.req.path)
  )
    return next();
  const id = c.req.header('X-Workspace-Id');
  if (id) {
    if (!(await canBrowseWorkspace(c.env.DB, id, c.get('userId'))))
      return c.json(
        { error: c.get('t')('errors.forbidden'), code: 'workspace_access_revoked' },
        403,
      );
    c.set('workspaceId', id);
  }
  const teamMatch = /^\/api\/teams\/([^/]+)/.exec(c.req.path);
  if (teamMatch) {
    const team = await c.env.DB.prepare('SELECT workspace_id FROM teams WHERE id=?')
      .bind(teamMatch[1])
      .first<{ workspace_id: string | null }>();
    if (team?.workspace_id && !(await workspaceRole(c.env.DB, team.workspace_id, c.get('userId'))))
      return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  }
  return next();
};
