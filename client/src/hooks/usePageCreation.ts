import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAppContext } from '../App';
import * as api from '../lib/api';
import { useI18n } from '../i18n';

export interface PageDestination {
  parentId?: string | null;
  scope?: string;
  teamId?: string | null;
  workspaceId?: string | null;
}
export function usePageCreation() {
  const { refreshPages, pages } = useAppContext(),
    navigate = useNavigate(),
    { t } = useI18n();
  const [creating, setCreating] = useState(false),
    [error, setError] = useState('');
  const locked = useRef(false);
  const attempt = useRef<{
    signature: string;
    id: string;
    options: PageDestination & { type: 'doc' | 'database' };
  } | null>(null);
  const create = async (type: 'doc' | 'database', destination: PageDestination = {}) => {
    if (locked.current) return null;
    const options = {
      parentId: destination.parentId ?? null,
      scope: destination.scope ?? 'personal',
      teamId: destination.teamId ?? null,
      workspaceId: destination.workspaceId ?? api.getWorkspaceId(),
      type,
    };
    const signature = JSON.stringify(options);
    if (attempt.current?.signature !== signature)
      attempt.current = { signature, id: crypto.randomUUID(), options };
    const creationId = attempt.current.id;
    locked.current = true;
    setCreating(true);
    setError('');
    try {
      const parent = options.parentId ? pages[options.parentId] : undefined;
      let page: api.Page;
      if (parent?.type === 'database') {
        if (type !== 'doc') throw new Error(t('creation.databaseRowOnly'));
        const now = new Date().toISOString();
        await api.mutateDatabase(
          parent.id,
          { type: 'row.add', row: { id: creationId, cells: {}, createdAt: now, updatedAt: now } },
          options.workspaceId,
        );
        const child = await api.databaseRowPage(parent.id, creationId, options.workspaceId);
        page = await api.fetchPage(child.pageId, options.workspaceId);
      } else page = await api.createPage({ ...options, creationId });
      attempt.current = null;
      if (page.workspaceId === api.getWorkspaceId()) {
        await refreshPages();
        if (page.workspaceId === api.getWorkspaceId()) navigate(`/${page.id}`);
      }
      return page;
    } catch (error) {
      setError(error instanceof Error ? error.message : t('creation.failed'));
      throw error;
    } finally {
      locked.current = false;
      setCreating(false);
    }
  };
  return {
    create,
    creating,
    error,
    clearError: () => setError(''),
    retry: () =>
      attempt.current
        ? create(attempt.current.options.type, attempt.current.options)
        : Promise.resolve(null),
  };
}
