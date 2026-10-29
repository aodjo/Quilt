import { useEffect, useState } from 'react';
import { Modal } from './Modal';
import { useI18n } from '../i18n';

interface Publication { url: string; updatedAt: number }
export function PublishDialog({ pageId, title, getContent, onClose }: { pageId: string; title: string; getContent: () => string; onClose: () => void }) {
  const { t } = useI18n();
  const [publication, setPublication] = useState<Publication | null>(null);
  const [canPublish, setCanPublish] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const endpoint = `/api/hosting/pages/${encodeURIComponent(pageId)}/publication`;
  useEffect(() => {
    let active = true;
    fetch(endpoint).then(async response => {
      if (!response.ok) throw new Error(t('publish.failed'));
      const result = await response.json();
      if (active) { setPublication(result.publication); setCanPublish(result.canPublish); }
    }).catch(() => { if (active) setError(t('publish.failed')); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [endpoint, t]);
  const update = async (remove: boolean) => {
    setBusy(true); setError(''); setCopied(false);
    try {
      const response = await fetch(endpoint, { method: remove ? 'DELETE' : 'PUT', headers: { 'Content-Type': 'application/json' }, body: remove ? undefined : JSON.stringify({ title, content: getContent() }) });
      if (!response.ok) throw new Error(t('publish.failed'));
      const result = await response.json(); setPublication(remove ? null : result.publication);
    } catch { setError(t('publish.failed')); }
    finally { setBusy(false); }
  };
  return <Modal open onClose={onClose}>
    <section className="publish-dialog" role="dialog" aria-modal="true" aria-label={t('publish.share')}>
      <h2>{t('publish.share')}</h2>
      <p>{t('publish.explanation')}</p>
      {!canPublish && !busy && <p>{t('publish.ownerOnly')}</p>}
      {publication && <>
        <label>{t('publish.link')}<input readOnly value={publication.url} onFocus={event => event.target.select()} /></label>
        <div className="publish-actions">
          <button onClick={async () => { try { await navigator.clipboard.writeText(publication.url); setCopied(true); } catch { setError(t('publish.copyFailed')); } }}>{copied ? t('publish.copied') : t('publish.copy')}</button>
          <a href={publication.url} target="_blank" rel="noopener noreferrer">{t('publish.open')}</a>
        </div>
      </>}
      {error && <p role="alert">{error}</p>}
      <div className="publish-actions">
        {canPublish && <button disabled={busy} onClick={() => void update(false)}>{publication ? t('publish.update') : t('publish.publish')}</button>}
        {canPublish && publication && <button disabled={busy} onClick={() => void update(true)}>{t('publish.revoke')}</button>}
        <button onClick={onClose}>{t('common.cancel')}</button>
      </div>
    </section>
  </Modal>;
}
