import { useEffect, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n';
import { usePageAccessRequest } from '../hooks/usePageAccessRequest';
import './page-access-request.css';

export function PageAccessRequest({ pageId, onGranted }: { pageId: string; onGranted: () => void }) {
  const { t } = useI18n();
  const [message, setMessage] = useState('');
  const { status, sending, sendFailed, submit, retry } = usePageAccessRequest(pageId, 'view');

  useEffect(() => {
    if (status === 'accessible') onGranted();
  }, [status, onGranted]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (await submit(message)) setMessage('');
  };

  if (status === 'unavailable') return <div className="page"><div className="empty">{t('app.pageNotFound')}</div></div>;

  const canRequest = status === 'available' || status === 'declined' || status === 'approved';
  return (
    <div className="page">
      <section className="page-access-request" data-page-access-request>
        <h1>{t('pageAccess.title')}</h1>
        <div role="status" className="page-access-request-status" data-access-request-status={status ?? 'loading'}>
          {status === 'pending' && t('pageAccess.pending')}
          {status === 'declined' && t('pageAccess.declined')}
          {status === 'failed' && t('pageAccess.failed')}
          {(status === 'available' || status === 'approved') && t('pageAccess.description')}
          {(status === undefined || status === 'accessible') && t('common.loading')}
        </div>
        {canRequest && (
          <form onSubmit={handleSubmit}>
            <label>
              {t('pageAccess.message')}
              <textarea
                data-access-request-message
                value={message}
                onChange={(event) => setMessage(event.currentTarget.value)}
                rows={3}
                maxLength={1000}
                disabled={sending}
              />
            </label>
            {sendFailed && <p role="alert">{t('pageAccess.sendFailed')}</p>}
            <button className="home-action-btn" type="submit" data-access-request-submit disabled={sending}>
              {t(sending ? 'common.loading' : status === 'declined' ? 'pageAccess.requestAgain' : 'pageAccess.request')}
            </button>
          </form>
        )}
        {status === 'failed' && (
          <button className="home-action-btn" type="button" onClick={retry}>
            {t('pageAccess.retry')}
          </button>
        )}
      </section>
    </div>
  );
}
