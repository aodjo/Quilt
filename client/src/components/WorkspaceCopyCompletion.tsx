import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useI18n } from '../i18n';
import type { Workspace, WorkspaceCopyResult } from '../lib/api';
import { useWorkspaces } from '../workspaces';

type CompleteWorkspaceCopy = (result: WorkspaceCopyResult, target: Workspace, openSourceId?: string) => void;

const Context = createContext<CompleteWorkspaceCopy>(() => undefined);

export const useWorkspaceCopyCompletion = () => useContext(Context);

export function WorkspaceCopyCompletion({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const { select } = useWorkspaces();
  const navigate = useNavigate();
  const [notice, setNotice] = useState<{ count: number; name: string }>();

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const complete: CompleteWorkspaceCopy = (result, target, openSourceId) => {
    const copiedPage = result.copies.find(({ sourceId }) => sourceId === openSourceId);
    if (copiedPage) {
      select(target.id, true);
      navigate(`/${encodeURIComponent(copiedPage.pageId)}`);
    }
    setNotice({ count: result.copies.length, name: target.name });
  };

  return <Context.Provider value={complete}>
    {children}
    {notice && <p className="qdb-view-link-status" data-workspace-copy-feedback="" role="status">
      {t('workspace.copy.completed', notice)}
    </p>}
  </Context.Provider>;
}
