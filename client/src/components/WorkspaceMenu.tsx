import { useEffect, useState } from 'react';
import type { RefObject } from 'react';
import { Check, Mail, MoreHorizontal, Plus, Settings, UserRoundPlus } from 'lucide-react';
import { useI18n } from '../i18n';
import { useWorkspaces, WorkspaceInvitations } from '../workspaces';
import * as api from '../lib/api';
import type { BrowserAccount, User } from '../lib/api';
import './workspace-menu.css';

interface Props {
  user: User;
  onClose: (restoreFocus?: boolean) => void;
  onOpenSettings: () => void;
  anchor: { top: number; left: number };
  menuRef: RefObject<HTMLDivElement | null>;
}

export function WorkspaceMenu({ user, onClose, onOpenSettings, anchor, menuRef }: Props) {
  const { t } = useI18n(),
    workspace = useWorkspaces();
  const [accounts, setAccounts] = useState<BrowserAccount[] | null>(null),
    [local, setLocal] = useState(false),
    [canAdd, setCanAdd] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [more, setMore] = useState<string | null>(null);
  useEffect(() => {
    menuRef.current
      ?.querySelector<HTMLButtonElement>('.workspace-menu-actions button')
      ?.focus({ preventScroll: true });
  }, [menuRef]);
  useEffect(() => {
    let alive = true;
    void api
      .fetchBrowserAccounts()
      .then((data) => {
        if (!alive) return;
        setAccounts(data.accounts);
        setLocal(!!data.local);
        setCanAdd(data.canAddAccount);
        if (!data.accounts.some((account) => account.active && account.user.id === user.id))
          window.location.href = '/login';
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [user.id]);
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('workspace.failed'));
      setBusy(false);
    }
  };
  const choose = async (account: BrowserAccount, id?: string, create = false) => {
    if (account.active) {
      onClose();
      if (create) workspace.openCreate();
      else if (id) workspace.select(id);
      return;
    }
    await api.switchBrowserAccount(account.user.id, id);
    if (id)
      try {
        localStorage.setItem(`quilt.workspace.${account.user.id}`, id);
      } catch {
        /* Selection is optional. */
      }
    if (create)
      try {
        sessionStorage.setItem('quilt.create-workspace', account.user.id);
      } catch {
        /* Onboarding still offers creation. */
      }
    window.location.href = '/';
  };
  const initial = (name: string) => Array.from(name.trim())[0]?.toUpperCase() ?? 'Q';
  const menuWidth = Math.min(300, window.innerWidth - 16);
  return (
    <div
      className="workspace-account-menu"
      ref={menuRef}
      role="dialog"
      aria-label={t('workspace.switcher')}
      style={{
        width: menuWidth,
        bottom: window.innerHeight - anchor.top,
        left: Math.max(8, Math.min(anchor.left, window.innerWidth - menuWidth - 8)),
        maxHeight: Math.min(560, Math.max(120, anchor.top - 8)),
      }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (!more && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
          const actions = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:enabled,a[href]'));
          if (!actions.length) return;
          const index = actions.indexOf(document.activeElement as HTMLElement);
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? actions.length - 1 :
            (index + (e.key === 'ArrowDown' ? 1 : -1) + actions.length) % actions.length;
          e.preventDefault();
          e.stopPropagation();
          actions[next].focus();
        }
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (more) {
            menuRef.current
              ?.querySelector<HTMLButtonElement>('.workspace-account-more[aria-expanded="true"]')
              ?.focus();
            setMore(null);
          } else onClose(true);
        }
      }}
    >
      <header className="workspace-menu-current">
        <span className="workspace-menu-current-icon" aria-hidden="true">
          {initial(workspace.active.name)}
        </span>
        <div>
          <strong title={workspace.active.name}>{workspace.active.name}</strong>
          {workspace.active.memberCount !== undefined && (
            <span>{t('workspace.memberCount', { count: workspace.active.memberCount })}</span>
          )}
        </div>
      </header>
      <div className="workspace-menu-actions">
        <button
          disabled={busy}
          onClick={() => {
            onClose();
            onOpenSettings();
          }}
        >
          <Settings aria-hidden="true" />
          {t('sidebar.settings')}
        </button>
        <button
          disabled={busy || workspace.active.role !== 'owner'}
          title={workspace.active.role !== 'owner' ? t('workspace.inviteOwnerOnly') : undefined}
          onClick={() => {
            onClose();
            workspace.openManage(true);
          }}
        >
          <Mail aria-hidden="true" />
          {t('workspace.invite')}
        </button>
        {canAdd && !busy ? (
          <a href={local ? '/login' : api.GOOGLE_SIGN_IN_URL}>
            <UserRoundPlus aria-hidden="true" />
            {t('workspace.addAccount')}
          </a>
        ) : (
          <button disabled title={t('workspace.accountSignInUnavailable')}>
            <UserRoundPlus aria-hidden="true" />
            {t('workspace.addAccount')}
          </button>
        )}
      </div>
      <div className="workspace-account-list">
        {accounts === null && !error && (
          <p className="workspace-menu-loading">{t('common.loading')}</p>
        )}
        {accounts?.map((account) => (
          <section
            className="workspace-account-group"
            key={account.user.id}
            aria-label={account.user.email || account.user.username}
          >
            <div className="workspace-account-heading">
              <span title={account.user.email || account.user.username}>
                {account.user.email || account.user.username}
              </span>
              <button
                className="workspace-account-more"
                disabled={busy}
                aria-expanded={more === account.user.id}
                aria-label={t('workspace.accountOptions', {
                  email: account.user.email || account.user.username,
                })}
                onClick={() => setMore(more === account.user.id ? null : account.user.id)}
              >
                <MoreHorizontal aria-hidden="true" />
              </button>
              {more === account.user.id && (
                <div className="workspace-account-options">
                  <button
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await api.logoutBrowserAccount(account.user.id);
                        window.location.href = '/';
                      })
                    }
                  >
                    {t('workspace.logoutAccount')}
                  </button>
                </div>
              )}
            </div>
            {account.workspaces.map((space) => (
              <button
                key={space.id}
                className="workspace-account-row"
                disabled={busy}
                aria-label={space.name}
                aria-pressed={account.active && space.id === workspace.active.id}
                onClick={() => void run(() => choose(account, space.id))}
              >
                <span className="workspace-account-icon" aria-hidden="true">
                  {initial(space.name)}
                </span>
                <span title={space.name}>{space.name}</span>
                {account.active && space.id === workspace.active.id && (
                  <Check className="workspace-account-check" aria-hidden="true" />
                )}
              </button>
            ))}
            <button
              className="workspace-account-new"
              disabled={busy}
              onClick={() => void run(() => choose(account, undefined, true))}
            >
              <Plus aria-hidden="true" />
              {t('workspace.create')}
            </button>
            {account.active && workspace.invitations.length > 0 && <WorkspaceInvitations />}
          </section>
        ))}
      </div>
      {error && (
        <p className="workspace-menu-error" role="alert">
          {error}
        </p>
      )}
      <footer className="workspace-menu-footer">
        <button
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await api.logoutAllBrowserAccounts();
              window.location.href = '/login';
            })
          }
        >
          {t('workspace.logoutAll')}
        </button>
      </footer>
    </div>
  );
}
