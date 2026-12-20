import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, Globe, Lock, Users } from 'lucide-react';
import * as api from '../lib/api';
import type { PagePermission, PageSharing } from '../lib/api';
import { useAppContext } from '../App';
import { useWorkspaces } from '../workspaces';
import { useI18n } from '../i18n';
import { PageEditAccessControls } from './PageEditAccessControls';

const levels: PagePermission[] = ['full', 'edit', 'comment', 'view'];
export function PageSharingControls({
  pageId,
  onAccessChange,
}: {
  pageId: string;
  onAccessChange: (linkAccess: boolean) => void;
}) {
  const { t } = useI18n(),
    { user, pages, teams, refreshPages } = useAppContext(),
    workspace = useWorkspaces();
  const [data, setData] = useState<PageSharing | null>(null),
    [email, setEmail] = useState(''),
    [message, setMessage] = useState(''),
    [level, setLevel] = useState<PagePermission>('edit');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  useEffect(() => {
    let active = true;
    void api
      .fetchPageSharing(pageId)
      .then((value) => {
        if (active) {
          setData(value);
          onAccessChange(value.linkAccess);
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [pageId, onAccessChange]);
  const reloadAccess = useCallback(() => {
    void refreshPages();
    void api.fetchPageSharing(pageId).then((value) => {
      setData(value);
      onAccessChange(value.linkAccess);
    }).catch(() => setError(t('pageAccess.failed')));
  }, [pageId, onAccessChange, refreshPages, t]);
  const editable = data?.permission === 'full' && !pages[pageId]?.wrappedKey;
  const run = async (action: () => Promise<PageSharing>, inviting = false) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const value = await action();
      setData(value);
      onAccessChange(value.linkAccess);
      await refreshPages();
      if (inviting) {
        setEmail('');
        setMessage('');
        setNotice(t('sharing.invited'));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : t('publish.failed'));
    } finally {
      setBusy(false);
    }
  };
  const options = levels.map((value) => (
    <option key={value} value={value}>
      {t(`sharing.${value}`)}
    </option>
  ));
  const people = data
    ? [
        ...(data.owner ? [{ ...data.owner, permission: 'owner' as const }] : []),
        ...data.people.filter((p) => p.id !== data.owner?.id),
      ]
    : [];
  return (
    <div className="page-sharing-controls">
      {editable && (
        <form
          className="page-share-invite"
          onSubmit={(event) => {
            event.preventDefault();
            void run(() => api.invitePagePerson(pageId, email, level, message.trim() || undefined), true);
          }}
        >
          <div className="page-share-invite-entry">
            <input
              type="email"
              required
              maxLength={254}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder={t('sharing.emailPlaceholder')}
              aria-label={t('sharing.email')}
              disabled={busy}
            />
            <select
              value={level}
              aria-label={t('sharing.invitePermission')}
              onChange={(event) => setLevel(event.target.value as PagePermission)}
              disabled={busy}
            >
              {options}
            </select>
          </div>
          {email.trim() && (
            <textarea
              className="page-share-invite-note"
              data-page-invite-message=""
              aria-label={t('sharing.inviteMessage')}
              placeholder={t('sharing.inviteMessage')}
              rows={2}
              maxLength={1000}
              value={message}
              onChange={(event) => setMessage(event.currentTarget.value)}
              disabled={busy}
            />
          )}
          <button className="document-primary-button" disabled={busy || !email.trim()}>
            {t('sharing.invite')}
          </button>
        </form>
      )}
      {!data && !error && <p className="document-publish-description">{t('common.loading')}</p>}
      {data && (
        <>
          {user && data.permission && (
            <PageEditAccessControls
              pageId={pageId}
              permission={data.permission}
              encrypted={!!pages[pageId]?.wrappedKey}
              onGranted={reloadAccess}
            />
          )}
          <ul className="page-share-people">
            {people.map((person) => (
              <li key={person.id}>
                <span className="page-share-avatar" aria-hidden="true">
                  {Array.from(person.name || person.username)[0]?.toUpperCase()}
                  {person.profileImage && (
                    <img
                      src={person.profileImage}
                      alt=""
                      referrerPolicy="no-referrer"
                      onError={(event) => {
                        event.currentTarget.style.display = 'none';
                      }}
                    />
                  )}
                </span>
                <div className="page-share-person">
                  <strong>
                    {person.name || person.email || person.username}
                    {person.id === user?.id && <small>{t('sharing.you')}</small>}
                  </strong>
                  <span>{person.email}</span>
                </div>
                {person.permission === 'owner' ? (
                  <span className="page-share-owner" title={t('sharing.ownerHint')}>
                    {t('publish.owner')}
                  </span>
                ) : (
                  <select
                    disabled={!editable || busy || person.id === user?.id}
                    aria-label={t('sharing.personPermission', { name: person.email })}
                    value={person.permission}
                    onChange={(event) =>
                      void run(() =>
                        api.changePagePerson(
                          pageId,
                          person.id,
                          event.target.value as PagePermission | 'remove',
                        ),
                      )
                    }
                  >
                    {options}
                    <option value="remove">{t('sharing.remove')}</option>
                  </select>
                )}
              </li>
            ))}
          </ul>
          {data.inherited && (
            <p className="page-share-inherited">
              {t('sharing.inherited', { title: data.inherited.title || t('common.untitled') })}
            </p>
          )}
          <div className="page-share-general">
            <h3>{t('sharing.general')}</h3>
            <div className="page-share-general-row">
              <span className="document-access-icon">
                {data.general.access === 'restricted' ? (
                  <Lock aria-hidden="true" />
                ) : data.general.access === 'link' ? (
                  <Globe aria-hidden="true" />
                ) : (
                  <Users aria-hidden="true" />
                )}
              </span>
              <div className="page-share-general-choice">
                <span>
                  <select
                    aria-label={t('sharing.general')}
                    value={data.general.access}
                    disabled={!editable || busy}
                    onChange={(event) => {
                      void run(() =>
                        api.changePageSharing(pageId, {
                          access: event.target.value as 'restricted' | 'workspace' | 'link',
                          permission:
                            event.target.value === 'link' ? 'view' : data.general.permission,
                        }),
                      );
                    }}
                  >
                    <option value="restricted">{t('sharing.restricted')}</option>
                    {workspace.active.role !== 'guest' && (
                      <option value="workspace">
                        {t('sharing.workspace', { name: workspace.active.name })}
                      </option>
                    )}
                    {data.general.access === 'team' && (
                      <option value="team">
                        {teams.find((team) => team.id === pages[pageId]?.teamId)?.name ||
                          t('sharing.team')}
                      </option>
                    )}
                    <option value="link">{t('sharing.link')}</option>
                  </select>
                  <ChevronDown aria-hidden="true" />
                </span>
                <p>
                  {t(
                    data.general.access === 'restricted'
                      ? 'sharing.restrictedHelp'
                      : data.general.access === 'link'
                        ? `sharing.linkHelp.${data.general.permission}`
                        : 'sharing.workspaceHelp',
                  )}
                </p>
              </div>
              {(data.general.access === 'workspace' || data.general.access === 'link') && (
                <select
                  aria-label={t('sharing.generalPermission')}
                  value={data.general.permission}
                  disabled={!editable || busy}
                  onChange={(event) =>
                    void run(() =>
                      api.changePageSharing(pageId, {
                        access: data.general.access as 'workspace' | 'link',
                        permission: event.target.value as PagePermission,
                      }),
                    )
                  }
                >
                  {levels
                    .filter((value) => data.general.access !== 'link' || value !== 'full')
                    .map((value) => (
                      <option key={value} value={value}>
                        {t(`sharing.${value}`)}
                      </option>
                    ))}
                </select>
              )}
            </div>
          </div>
        </>
      )}
      {notice && (
        <p className="page-share-notice" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="document-share-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
