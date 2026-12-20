import { ArrowUpRight, Download, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n';
import { useServerUpdate } from './useServerUpdate';

export function ServerUpdatePanel() {
  const { t } = useI18n();
  const { status, checking, check, running, offline, phase, install } = useServerUpdate();
  return (
    <section className="admin-panel">
      <h2>{t('admin.sections.updates')}</h2>
      <div className="admin-update-row">
        <div>
          <strong>Quilt v{status?.current || __APP_VERSION__}
            {status?.target && <> → v{status.target}</>}
          </strong>
          <p role="status" className="admin-note">{t('serverUpdate.' + (phase === 'disabled' && status?.host === 'workers' ? 'workersDisabled' : phase))}</p>
          {install && <p className="admin-note">{t(status?.host === 'workers' ? 'serverUpdate.workflow' : 'serverUpdate.backupHint')}</p>}
          {status?.url && <a href={status.url} target="_blank" rel="noopener noreferrer">
            {t(status.url.includes('/actions/runs/') ? 'serverUpdate.run' : 'serverUpdate.notes')} <ArrowUpRight size={14} />
          </a>}
        </div>
        {phase === 'installed' ? (
          <button className="admin-primary" onClick={() => location.reload()}>{t('serverUpdate.reload')}</button>
        ) : install ? (
          <button className="admin-primary" disabled={checking} onClick={() => void check(install)}>
            <Download size={15} />{t(checking ? 'serverUpdate.starting' : 'serverUpdate.install')}
          </button>
        ) : !running && !offline && phase !== 'disabled' && (
          <button className="admin-update-check" disabled={checking} onClick={() => void check()}>
            <RefreshCw size={15} />{t(checking ? 'update.checking' : 'update.check')}
          </button>
        )}
      </div>
    </section>
  );
}
