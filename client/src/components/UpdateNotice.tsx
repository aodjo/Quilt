import { compareBuild } from '../lib/compareBuild';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import './update-notice.css';

const interval = 5 * 60_000;
const reminder = 'quilt.update.later';

async function availableUpdate(signal: AbortSignal) {
  const response = await fetch('/version.json', { cache: 'no-store', signal });
  if (!response.ok) throw new Error('Update check failed');
  const nodes = document.querySelectorAll('script[type="module"][src],link[rel="stylesheet"]');
  const loaded = new Set(Array.from(nodes, node => node.getAttribute('src') ?? node.getAttribute('href')));
  return compareBuild(await response.json(), __APP_VERSION__, loaded);
}

export function UpdateNotice({ manual = false }: { manual?: boolean }) {
  const { t } = useI18n();
  const [notice, setNotice] = useState<'current' | 'error' | { version: string; id: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const check = useCallback(async (explicit: boolean) => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setChecking(true);
    const timer = window.setTimeout(() => request.abort(), 10000);
    try {
      const update = await availableUpdate(request.signal);
      if (pending.current !== request) return;
      if (!update) setNotice(explicit ? 'current' : null);
      else if (explicit || sessionStorage.getItem(reminder) !== update.id) setNotice(update);
    } catch {
      if (explicit && pending.current === request) setNotice('error');
    } finally {
      clearTimeout(timer);
      if (pending.current === request) {
        pending.current = null;
        setChecking(false);
      }
    }
  }, []);

  useEffect(() => {
    const refresh = () => {
      if (!document.hidden && !pending.current) void check(false);
    };
    refresh();
    const timer = window.setInterval(refresh, interval);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      pending.current?.abort();
      pending.current = null;
    };
  }, [check]);

  const update = typeof notice === 'object' ? notice : null;
  function dismiss() {
    setNotice(null);
    if (update) sessionStorage.setItem(reminder, update.id);
  }
  return <>
    {manual && <button disabled={checking} onClick={() => void check(true)}>
      {t(checking ? 'update.checking' : 'update.check')}
    </button>}
    {notice && createPortal(
      <aside className="quilt-update" role="status">
        {update ? <>
          <strong>{t('update.available')}</strong>
          <div>v{__APP_VERSION__} → {update.version === __APP_VERSION__ ? t('update.build') : 'v' + update.version}</div>
          <p>{t('update.hint')}</p>
        </> : t(notice === 'error' ? 'update.error' : 'update.current')}
        <div className="quilt-update-actions">
          <button onClick={dismiss}>{t(update ? 'update.later' : 'update.close')}</button>
          {update && <button onClick={() => window.location.reload()}>{t('update.now')}</button>}
        </div>
      </aside>, document.body)}
  </>;
}
