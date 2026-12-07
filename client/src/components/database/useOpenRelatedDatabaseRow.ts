import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useI18n } from '../../i18n';
import { ApiError, fetchDatabase, getWorkspaceId, type DbData, type DbProperty } from '../../lib/api';
import { readRelatedRowPeek, relatedRowPeekLocation } from '../../lib/pagePeek';

interface Options {
  sourceId?: string | null;
  workspaceId: string | null;
  enabled: boolean;
  beforeOpen?: () => Promise<boolean>;
  onError: (message: string) => void;
}

export function useOpenRelatedDatabaseRow(data: DbData | null | undefined, {
  sourceId, workspaceId, enabled, beforeOpen, onError,
}: Options) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const request = useRef<AbortController>(null);
  useLayoutEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, [enabled, location.key, sourceId, workspaceId]);

  if (!enabled || !data) return undefined;
  return (property: DbProperty, rowId: string) => {
    const current = data.schema.properties.find(({ id }) => id === property.id);
    const targetId = current?.type === 'relation' ? current.relation?.databaseId : undefined;
    if (!targetId || !data.relationOptions?.[property.id]?.some(({ id }) => id === rowId) ||
        request.current || getWorkspaceId() !== workspaceId) return;

    const controller = new AbortController();
    request.current = controller;
    const isCurrent = () => !controller.signal.aborted && getWorkspaceId() === workspaceId;
    onError('');
    const open = async () => {
      try {
        if ((beforeOpen && !await beforeOpen()) || !isCurrent()) return;
        const target = await fetchDatabase(targetId, controller.signal, workspaceId);
        if (!isCurrent()) return;
        if (!target.rows.some(({ id }) => id === rowId)) {
          onError(t('dbx.row.loadFailed'));
          return;
        }

        const opened = readRelatedRowPeek(location.search);
        if (opened?.databaseId === targetId && opened.rowId === rowId) return;
        navigate(relatedRowPeekLocation(location, { databaseId: targetId, rowId }), {
          state: { relatedRowPeekPushed: true },
          preventScrollReset: true,
        });
      } catch (error) {
        if (isCurrent()) onError(error instanceof ApiError ? error.message : t('dbx.row.loadFailed'));
      } finally {
        if (request.current === controller) request.current = null;
      }
    };
    void open();
  };
}
