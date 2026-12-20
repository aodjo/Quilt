import currentNotes from '../../release-notes.json';
import { compareBuild, loadedBuildLabel, releaseNotes } from '../lib/compareBuild';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import { useServerUpdate } from './useServerUpdate';
import './update-notice.css';

const interval = 5 * 60_000;
const reminder = 'quilt.update.later';

function loadedAssets() {
  const nodes = document.querySelectorAll('script[type="module"][src],link[rel="stylesheet"]');
  return new Set(Array.from(nodes, node => node.getAttribute('src') ?? node.getAttribute('href')));
}

async function availableUpdate(signal: AbortSignal, locale: 'ko' | 'en') {
  const response = await fetch('/version.json', { cache: 'no-store', signal });
  if (!response.ok) throw new Error('Update check failed');
  const manifest = await response.json();
  const update = compareBuild(manifest, __APP_VERSION__, loadedAssets());
  if (!update) return null;
  const notes = releaseNotes(manifest, locale).filter(line => !currentNotes[locale].includes(line));
  return { ...update, notes };
}

type Update = NonNullable<Awaited<ReturnType<typeof availableUpdate>>>;

function Changes({ lines }: { lines: string[] }) {
  return <ul>{lines.map((line, i) => <li key={i}>{line}</li>)}</ul>;
}

export function UpdateNotice({ manual = false }: { manual?: boolean }) {
  const { t, locale } = useI18n();
  const server = useServerUpdate(true);
  const [later, setLater] = useState(() => sessionStorage.getItem('quilt.server.later'));
  const [started, setStarted] = useState(false);
  const [notice, setNotice] = useState<'current' | 'error' | Update | null>(null);
  const [checking, setChecking] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const check = useCallback(async (explicit: boolean) => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setChecking(true);
    const timer = window.setTimeout(() => request.abort(), 10000);
    try {
      const update = await availableUpdate(request.signal, locale);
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
  }, [locale]);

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
  const { status, phase, install } = server;
  const target = status?.target;
  const showRelease = target && target !== later && (install || server.running);
  const showResult = started && (server.offline || phase === 'installed' || phase === 'unreachable');
  if (status && (showRelease || showResult)) {
    const finished = phase === 'installed';
    const dismissServer = () => {
      if (target) {
        sessionStorage.setItem('quilt.server.later', target);
        setLater(target);
      }
      setStarted(false);
    };
    return createPortal(
      <aside className="quilt-update" role="status">
        <strong>{t(install && phase === 'available' ? 'update.available' : 'admin.sections.updates')}</strong>
        <div className="quilt-update-versions">
          v{status.current}{target && <> → v{target}</>}
        </div>
        <p>{t('serverUpdate.' + phase)}</p>
        {install && <p>{t(status.host === 'workers' ? 'serverUpdate.workflow' : 'serverUpdate.backupHint')}</p>}
        {status.url && <a href={status.url} target="_blank" rel="noopener noreferrer">
          {t(status.url.includes('/actions/runs/') ? 'serverUpdate.run' : 'serverUpdate.notes')}
        </a>}
        <div className="quilt-update-actions">
          <button onClick={dismissServer}>{t(install ? 'update.later' : 'update.close')}</button>
          {install && <button disabled={server.checking} onClick={() => {
            setStarted(true);
            void server.check(install);
          }}>{t(server.checking ? 'serverUpdate.starting' : 'serverUpdate.install')}</button>}
          {finished && <button onClick={() => location.reload()}>{t('serverUpdate.reload')}</button>}
          {phase === 'unreachable' && <button disabled={server.checking} onClick={() => void server.check()}>
            {t('update.check')}
          </button>}
        </div>
      </aside>, document.body,
    );
  }
  return <>
    {manual && <button disabled={checking} onClick={() => void check(true)}>
      {t(checking ? 'update.checking' : 'update.check')}
    </button>}
    {notice && createPortal(
      <aside className="quilt-update" role="status">
        {update ? <>
          <strong>{t('update.available')}</strong>
          <div className="quilt-update-versions">
            <span>v{__APP_VERSION__} <code>#{update.from}</code></span>
            <span>→</span>
            <span>v{update.version} <code>#{update.to}</code></span>
          </div>
          {update.builtAt !== null && <p>{t('update.builtAt', {
            time: new Date(update.builtAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }),
          })}</p>}
          <Changes lines={update.notes.length ? update.notes : [
            ...(update.styles ? [t('update.styles')] : []),
            ...(update.scripts ? [t('update.scripts')] : []),
          ]} />
          <p>{t('update.hint')}</p>
        </> : notice === 'error' ? t('update.error') : <>
          <strong>{t('update.current')}</strong>
          <div className="quilt-update-versions">v{__APP_VERSION__} <code>#{loadedBuildLabel(loadedAssets())}</code></div>
          <Changes lines={currentNotes[locale]} />
        </>}
        <div className="quilt-update-actions">
          <button onClick={dismiss}>{t(update ? 'update.later' : 'update.close')}</button>
          {update && <button onClick={() => window.location.reload()}>{t('update.now')}</button>}
        </div>
      </aside>, document.body)}
  </>;
}
