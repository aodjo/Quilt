import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Download, RefreshCw } from 'lucide-react';
import type { UpdateStatus } from '../../../worker/src/lib/server-update';
import { serverUpdate } from '../lib/api';
import { useI18n } from '../i18n';

const active = (status?: UpdateStatus) =>
  !!status && ['downloading', 'backup', 'restarting', 'deploying'].includes(status.phase);

export function ServerUpdatePanel() {
  const { t } = useI18n();
  const [status, setStatus] = useState<UpdateStatus>();
  const [checking, setChecking] = useState(false);
  const [offline, setOffline] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const deadline = useRef(0);
  const target = useRef<string | undefined>(undefined);
  const check = useCallback(async (version?: string) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setChecking(true);
    try {
      const next = await serverUpdate(version, AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]));
      if (controller.signal.aborted) return;
      if (active(next)) {
        target.current = next.target ?? version ?? target.current;
        deadline.current = Date.now() + 180000;
      }
      setOffline(false);
      if (next.current && next.current === target.current) {
        setStatus({ ...next, phase: 'installed', target: undefined });
        target.current = undefined;
      } else setStatus(next);
    } catch {
      if (controller.signal.aborted) return;
      if (Date.now() < deadline.current) setOffline(true);
      else {
        setOffline(false);
        setStatus(old => ({ host: old?.host ?? 'docker', current: old?.current ?? __APP_VERSION__, phase: 'unreachable' }));
      }
    } finally {
      if (pending.current === controller) {
        setChecking(false);
        pending.current = null;
      }
    }
  }, []);

  useEffect(() => {
    void check();
    return () => { pending.current?.abort(); pending.current = null; };
  }, [check]);
  const running = active(status);
  useEffect(() => {
    if ((!running && !offline) || checking) return;
    const timer = setTimeout(() => void check(), status?.host === 'workers' ? 10000 : 2000);
    return () => clearTimeout(timer);
  }, [running, offline, checking, check, status?.host]);

  const phase = offline ? 'offline' : status?.phase ?? 'checking';
  const install = (phase === 'available' || phase === 'failed') && status?.target;
  return (
    <section className="admin-panel">
      <h2>{t('admin.sections.updates')}</h2>
      <div className="admin-update-row">
        <div>
          <strong>Quilt v{status?.current || __APP_VERSION__}
            {status?.target && <> → v{status.target}</>}
          </strong>
          <p role="status" className="admin-note">{t('serverUpdate.' + (phase === 'disabled' && status?.host === 'workers' ? 'workersDisabled' : phase))}</p>
          {install && <p className="admin-note">{t(status.host === 'workers' ? 'serverUpdate.workflow' : 'serverUpdate.backupHint')}</p>}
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
