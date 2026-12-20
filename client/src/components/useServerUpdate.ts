import { useCallback, useEffect, useRef, useState } from 'react';
import type { UpdateStatus } from '../../../worker/src/lib/server-update';
import { serverUpdate } from '../lib/api';

const active = (status?: UpdateStatus) =>
  !!status && ['downloading', 'backup', 'restarting', 'deploying'].includes(status.phase);

export function useServerUpdate(background = false) {
  const [status, setStatus] = useState<UpdateStatus>();
  const [checking, setChecking] = useState(false);
  const [offline, setOffline] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const deadline = useRef(0);
  const target = useRef<string | undefined>(undefined);
  const check = useCallback(async (version?: string, passive = false) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setChecking(true);
    try {
      const next = await serverUpdate(version, AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]), passive);
      if (controller.signal.aborted) return;
      if (active(next)) {
        target.current = next.target ?? version ?? target.current;
        deadline.current = Date.now() + 180000;
      }
      setOffline(false);
      if (next.current && next.current === target.current && !active(next)) {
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
    let last = 0;
    const refresh = () => {
      if (background && (document.hidden || Date.now() - last < 60_000)) return;
      last = Date.now();
      void check(undefined, background && !target.current);
    };
    refresh();
    const timer = background ? window.setInterval(refresh, 5 * 60_000) : undefined;
    if (background) document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      pending.current?.abort();
      pending.current = null;
    };
  }, [background, check]);
  const running = active(status);
  useEffect(() => {
    if ((!running && !offline) || checking) return;
    const timer = setTimeout(() => void check(), status?.host === 'workers' ? 10000 : 2000);
    return () => clearTimeout(timer);
  }, [running, offline, checking, check, status?.host]);

  const phase = offline ? 'offline' : status?.phase ?? 'checking';
  const install = (phase === 'available' || phase === 'failed') && status?.target;
  const message = status?.direct && phase === 'deploying' ? 'serverUpdate.directProgress'
    : phase === 'disabled' && status?.host === 'workers' ? 'serverUpdate.workersDisabled'
    : 'serverUpdate.' + phase;
  const hint = status?.direct ? 'serverUpdate.directHint'
    : status?.host === 'workers' ? 'serverUpdate.workflow' : 'serverUpdate.backupHint';
  return { status, checking, check, running, offline, phase, install, message, hint };
}
