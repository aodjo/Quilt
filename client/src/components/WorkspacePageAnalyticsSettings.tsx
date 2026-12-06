import { useEffect, useId, useState } from 'react';
import { fetchWorkspacePageAnalytics, updateWorkspacePageAnalytics } from '../lib/api';
import { useI18n } from '../i18n';

export function WorkspacePageAnalyticsSettings({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n();
  const label = useId(), hint = useId();
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<'load' | 'save'>();

  useEffect(() => {
    const request = new AbortController();
    void fetchWorkspacePageAnalytics(workspaceId, request.signal).then((policy) => {
      if (!request.signal.aborted) setEnabled(policy.enabled);
    }).catch(() => {
      if (!request.signal.aborted) setError('load');
    });
    return () => request.abort();
  }, [workspaceId]);

  async function toggle() {
    if (enabled === undefined || saving) return;
    setSaving(true);
    setError(undefined);
    try { setEnabled((await updateWorkspacePageAnalytics(workspaceId, !enabled)).enabled); }
    catch { setError('save'); }
    finally { setSaving(false); }
  }

  return <section className="workspace-admin-panel" aria-labelledby={label}>
    <h2 id={label}>{t('workspace.analytics.title')}</h2>
    <div className="workspace-analytics-setting">
      <div>
        <strong>{t('workspace.analytics.label')}</strong>
        <p id={hint}>{t('workspace.analytics.hint')}</p>
      </div>
      {enabled !== undefined ? <button type="button" role="switch" className="workspace-analytics-switch"
        aria-label={t('workspace.analytics.label')} aria-describedby={hint} aria-checked={enabled}
        disabled={saving} onClick={() => void toggle()} />
        : !error && <span role="status">{t('common.loading')}</span>}
    </div>
    {error && <p role="alert">{t(error === 'load' ? 'workspace.analytics.loadFailed' : 'workspace.analytics.saveFailed')}</p>}
  </section>;
}
