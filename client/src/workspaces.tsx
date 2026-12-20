import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { ReactNode, FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import * as api from './lib/api';
import type { Workspace, WorkspaceInvitation, WorkspaceMember, User } from './lib/api';
import { Modal } from './components/Modal';
import { useI18n } from './i18n';
import './workspaces.css';

interface WorkspaceContextValue {
  active: Workspace;
  workspaces: Workspace[];
  invitations: WorkspaceInvitation[];
  select: (id: string, keepPath?: boolean) => void;
  refresh: (preferredId?: string) => Promise<void>;
  openCreate: () => void;
  openManage: (invite?: boolean) => void;
}
const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);
export const useOptionalWorkspaces = () => useContext(WorkspaceContext);
export function useWorkspaces() {
  const value = useOptionalWorkspaces();
  if (!value) throw new Error('Workspace context is unavailable');
  return value;
}

function CreateForm({
  onCreated,
  onCancel,
}: {
  onCreated: (id: string) => Promise<void>;
  onCancel?: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { workspace } = await api.createWorkspace(name);
      await onCreated(workspace.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('workspace.failed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="workspace-form" onSubmit={submit}>
      <h1>{t('workspace.create')}</h1>
      <label>
        {t('workspace.name')}
        <input
          autoFocus
          required
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
          disabled={busy}
          placeholder={t('workspace.namePlaceholder')}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="workspace-form-actions">
        {onCancel && (
          <button type="button" onClick={onCancel} disabled={busy}>
            {t('common.cancel')}
          </button>
        )}
        <button type="submit" disabled={busy || !name.trim()}>
          {busy ? t('common.loading') : t('workspace.create')}
        </button>
      </div>
    </form>
  );
}

function Invitations({
  invitations,
  onAnswer,
}: {
  invitations: WorkspaceInvitation[];
  onAnswer: (id: string, accept: boolean) => Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  if (!invitations.length) return null;
  const answer = async (id: string, accept: boolean) => {
    setBusy(true);
    setError('');
    try {
      await onAnswer(id, accept);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('workspace.failed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="workspace-invitations">
      <h2>{t('workspace.invitations')}</h2>
      {invitations.map((i) => (
        <div key={i.id} className="workspace-invitation">
          <span>{i.workspaceName}</span>
          <button disabled={busy} onClick={() => void answer(i.id, true)}>
            {t('workspace.accept')}
          </button>
          <button disabled={busy} onClick={() => void answer(i.id, false)}>
            {t('workspace.decline')}
          </button>
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function ManageWorkspace({
  workspace,
  onClose,
  onChanged,
  onLeft,
  focusInvite,
  section,
}: {
  workspace: Workspace;
  onClose: () => void;
  onChanged: () => Promise<void>;
  onLeft: () => Promise<void>;
  focusInvite?: boolean;
  section?: 'general' | 'people';
}) {
  const { t } = useI18n();
  const [name, setName] = useState(workspace.name),
    [email, setEmail] = useState(''),
    [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [invitations, setInvitations] = useState<
    Array<{ id: string; email: string; username: string }>
  >([]);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [inviting, setInviting] = useState(!section);
  const search = query.trim().toLocaleLowerCase();
  const visible = members.filter(member => [member.name, member.username, member.email]
    .some(value => value?.toLocaleLowerCase().includes(search)));
  const inviteRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusInvite || (section && inviting)) {
      inviteRef.current?.scrollIntoView({ block: 'center' });
      inviteRef.current?.focus();
    }
  }, [focusInvite, inviting, section]);
  const load = useCallback(async () => {
    const data = await api.fetchWorkspace(workspace.id);
    setMembers(data.members);
    setInvitations(data.invitations);
  }, [workspace.id]);
  useEffect(() => {
    void load().catch((e) => setError(e.message));
  }, [load]);
  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      await onChanged();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('workspace.failed'));
    } finally {
      setBusy(false);
    }
  };
  const content = (
      <div className="workspace-settings">
        {!section && <div className="workspace-settings-header">
          <div>
            <h1>{t(focusInvite ? 'workspace.invite' : 'workspace.manage')}</h1>
            {focusInvite && <small>{workspace.name}</small>}
          </div>
          <button onClick={onClose}>{t('common.cancel')}</button>
        </div>}
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {!focusInvite && section !== 'people' && <form
          className="workspace-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => api.renameWorkspace(workspace.id, name));
          }}
        >
          <label>
            {t('workspace.name')}
            <input
              value={name}
              maxLength={80}
              required
              onChange={(e) => setName(e.target.value)}
              disabled={busy || workspace.role !== 'owner'}
            />
          </label>
          {workspace.role === 'owner' && (
            <button disabled={busy || !name.trim() || name.trim() === workspace.name}>
              {t('workspace.saveName')}
            </button>
          )}
        </form>}
        {section !== 'general' && <>
        {!focusInvite && (<div className="workspace-directory-tools">
          <strong>{t('workspace.members')} {members.length}</strong>
          <input type="search" value={query} onChange={e => setQuery(e.target.value)}
            aria-label={t('workspace.findMember')} placeholder={t('workspace.findMember')} />
          {section && workspace.role === 'owner' && <button type="button" aria-expanded={inviting}
            onClick={() => setInviting(value => !value)}>{inviting ? t('common.cancel') : t('workspace.addMember')}</button>}
        </div>)}
            {workspace.role === 'owner' && inviting && <form
              className="workspace-invite-form"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  await api.inviteToWorkspace(workspace.id, email);
                  setEmail('');
                  setNotice(t('workspace.invited'));
                });
              }}
            >
              <label>
                {t('workspace.inviteEmail')}
                <input
                  ref={inviteRef}
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={busy}
                />
              </label>
              <button disabled={busy || !email.trim()}>{t('workspace.invite')}</button>
            </form>}
        {!focusInvite && <>
        {search && visible.length === 0 && <p>{t('workspace.noMember')}</p>}
        <ul className="workspace-members">
          {visible.map((member) => (
            <li key={member.id}>
              <i aria-hidden="true">{Array.from(member.name || member.username)[0]}</i>
              <div>
                <strong>{member.name || member.username}</strong>
                <span>{member.email || member.username}</span>
              </div>
              <span>{t(member.role === 'owner' ? 'workspace.owner' : 'workspace.member')}</span>
              {workspace.role === 'owner' && member.role !== 'owner' && (
                <button
                  disabled={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        t('workspace.removeConfirm', { name: member.name || member.username }),
                      )
                    )
                      void run(() => api.removeWorkspaceMember(workspace.id, member.id));
                  }}
                >
                  {t('workspace.remove')}
                </button>
              )}
            </li>
          ))}
        </ul>
        </>}
        {workspace.role === 'owner' && (
          <>
            {invitations.length > 0 && (
              <>
                <h2>{t('workspace.pending')}</h2>
                <ul className="workspace-members">
                  {invitations.map((invite) => (
                    <li key={invite.id}>
                      <span>{invite.email}</span>
                      <button
                        disabled={busy}
                        onClick={() =>
                          void run(() => api.cancelWorkspaceInvitation(workspace.id, invite.id))
                        }
                      >
                        {t('workspace.cancelInvite')}
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
        </>}
        {section !== 'people' && workspace.role !== 'owner' && (
          <button
            className="workspace-leave"
            disabled={busy}
            onClick={() => {
              if (window.confirm(t('workspace.leaveConfirm')))
                void run(async () => {
                  await api.leaveWorkspace(workspace.id);
                  await onLeft();
                });
            }}
          >
            {t('workspace.leave')}
          </button>
        )}
      </div>
  );
  return section ? content : <Modal open onClose={onClose}>{content}</Modal>;
}

export function WorkspaceProvider({ user, children }: { user: User; children: ReactNode }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]),
    [invitations, setInvitations] = useState<WorkspaceInvitation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null),
    [loading, setLoading] = useState(true),
    [error, setError] = useState('');
  const [creating, setCreating] = useState(false),
    [managing, setManaging] = useState(false);
  const [focusInvite, setFocusInvite] = useState(false);
  const selection = useRef<string | null>(null),
    version = useRef(0);
  const applySelection = useCallback(
    (id: string | null) => {
      selection.current = id;
      api.setWorkspaceId(id);
      setActiveId(id);
      try {
        if (id) localStorage.setItem(`quilt.workspace.${user.id}`, id);
        else localStorage.removeItem(`quilt.workspace.${user.id}`);
      } catch {
        /* Storage may be unavailable. */
      }
    },
    [user.id],
  );
  const refresh = useCallback(
    async (preferredId?: string) => {
      const generation = ++version.current;
      const data = await api.fetchWorkspaces();
      if (generation !== version.current) return;
      let previous = preferredId ?? selection.current;
      if (!previous)
        try {
          previous = localStorage.getItem(`quilt.workspace.${user.id}`);
        } catch {
          /* Use first workspace. */
        }
      const next =
        data.workspaces.find((w) => w.id === previous)?.id ??
        data.workspaces.find((w) => w.id === selection.current)?.id ??
        data.workspaces[0]?.id ??
        null;
      setWorkspaces(data.workspaces);
      setInvitations(data.invitations);
      applySelection(next);
      setError('');
      setLoading(false);
    },
    [user.id, applySelection],
  );
  useEffect(() => {
    void refresh()
      .then(() => {
        try {
          if (sessionStorage.getItem('quilt.create-workspace') === user.id) {
            sessionStorage.removeItem('quilt.create-workspace');
            setCreating(true);
          }
        } catch {
          /* Ignore unavailable storage. */
        }
      })
      .catch((e) => {
        setError(e.message);
        setLoading(false);
      });
    const update = () => {
      void refresh().catch(() => {});
    };
    const revoked = () => {
      const previous = api.getWorkspaceId();
      void refresh()
        .then(() => {
          if (api.getWorkspaceId() !== previous) navigateRef.current('/');
        })
        .catch(() => {});
    };
    window.addEventListener('focus', update);
    window.addEventListener('quilt:workspace-revoked', revoked);
    return () => {
      version.current++;
      api.setWorkspaceId(null);
      window.removeEventListener('focus', update);
      window.removeEventListener('quilt:workspace-revoked', revoked);
    };
  }, [refresh]);
  const active = workspaces.find((w) => w.id === activeId);
  const answer = async (id: string, accept: boolean) => {
    const result = await api.answerWorkspaceInvitation(id, accept);
    await refresh(accept ? result.workspaceId : undefined);
    navigate('/');
  };
  const created = async (id: string) => {
    navigate('/');
    await refresh(id);
    setCreating(false);
  };
  if (loading)
    return (
      <div className="app-loading">
        <div className="app-loading-spinner" />
      </div>
    );
  if (error)
    return (
      <div className="workspace-onboarding">
        <p role="alert">{error}</p>
        <button onClick={() => void refresh().catch((e) => setError(e.message))}>
          {t('login.retry')}
        </button>
      </div>
    );
  if (!active)
    return (
      <main className="workspace-onboarding">
        <div className="workspace-onboarding-header">
          <strong>Quilt</strong>
          <button
            onClick={() => {
              void api.logout().finally(() => {
                window.location.href = '/login';
              });
            }}
          >
            {t('sidebar.logout')}
          </button>
        </div>
        <div className="workspace-onboarding-content">
          <CreateForm onCreated={created} />
          <Invitations invitations={invitations} onAnswer={answer} />
        </div>
      </main>
    );
  return (
    <WorkspaceContext.Provider
      value={{
        active,
        workspaces,
        invitations,
        refresh,
        select: (id, keepPath) => {
          if (!workspaces.some((w) => w.id === id)) return;
          applySelection(id);
          setCreating(false);
          setManaging(false);
          if (!keepPath) navigate('/');
        },
        openCreate: () => setCreating(true),
        openManage: (invite = false) => {
          setFocusInvite(invite);
          setManaging(true);
        },
      }}
    >
      <Fragment key={active.id}>{children}</Fragment>
      {creating && (
        <Modal open onClose={() => setCreating(false)}>
          <CreateForm onCreated={created} onCancel={() => setCreating(false)} />
        </Modal>
      )}
      {managing && (
        <ManageWorkspace
          workspace={active}
          focusInvite={focusInvite}
          onClose={() => setManaging(false)}
          onChanged={() => refresh()}
          onLeft={async () => {
            setManaging(false);
            await refresh();
            navigate('/');
          }}
        />
      )}
    </WorkspaceContext.Provider>
  );
}

export function WorkspaceInvitations() {
  const workspace = useWorkspaces(),
    navigate = useNavigate();
  return (
    <Invitations
      invitations={workspace.invitations}
      onAnswer={async (id, accept) => {
        const result = await api.answerWorkspaceInvitation(id, accept);
        if (accept) navigate('/');
        await workspace.refresh(accept ? result.workspaceId : undefined);
      }}
    />
  );
}
