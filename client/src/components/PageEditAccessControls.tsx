import { useEffect, useId, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { usePageAccessRequest } from '../hooks/usePageAccessRequest';
import { useI18n } from '../i18n';
import type { PagePermission } from '../lib/api';

type Props = { pageId: string; permission: PagePermission; onGranted: () => void };

function EditAccessDisclosure({ pageId, permission, onGranted }: Props) {
  const { t } = useI18n();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const { status, sending, sendFailed, submit, retry } = usePageAccessRequest(pageId, 'edit');
  const canRequest = status === 'available' || status === 'declined' || status === 'approved';

  useEffect(() => {
    if (status === 'accessible') onGranted();
  }, [status, onGranted]);

  return (
    <>
      <div className="page-share-access-level">
        <span>{t('sharing.currentPermission')}</span>
        {canRequest ? (
          <button
            type="button"
            data-edit-access-toggle
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            onClick={() => setOpen(!open)}
          >
            {t(`sharing.${permission}`)} <ChevronDown aria-hidden="true" />
          </button>
        ) : <strong>{t(`sharing.${permission}`)}</strong>}
      </div>
      {open && canRequest && (
        <div id={menuId} className="page-share-edit-request-action">
          <button
            type="button"
            data-edit-access-submit
            disabled={sending}
            onClick={() => void submit().then((sent) => { if (sent) setOpen(false); })}
          >
            {t(sending ? 'common.loading' : 'sharing.requestEdit')}
          </button>
        </div>
      )}
      <div className="page-share-edit-request-status" role="status" data-edit-access-status={status ?? 'loading'}>
        {status === 'pending' && t('sharing.editRequestPending')}
        {status === 'declined' && t('sharing.editRequestDeclined')}
        {status === 'failed' && <button type="button" onClick={retry}>{t('sharing.editRequestRetry')}</button>}
      </div>
      {sendFailed && <p className="page-share-edit-request-error" role="alert">{t('pageAccess.sendFailed')}</p>}
    </>
  );
}

export function PageEditAccessControls({ pageId, permission, onGranted, encrypted }: Props & { encrypted: boolean }) {
  const { t } = useI18n();
  return (
    <section className="page-share-edit-request" data-edit-access-request>
      {!encrypted && (permission === 'view' || permission === 'comment') ? (
        <EditAccessDisclosure key={pageId} pageId={pageId} permission={permission} onGranted={onGranted} />
      ) : (
        <div className="page-share-access-level">
          <span>{t('sharing.currentPermission')}</span>
          <strong data-edit-access-status={permission === 'edit' || permission === 'full' ? 'accessible' : undefined}>
            {t(`sharing.${permission}`)}
          </strong>
        </div>
      )}
    </section>
  );
}
