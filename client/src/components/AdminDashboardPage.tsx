import { LoginFields, loginOptions } from './LoginOptions';
import { ServerUpdatePanel } from './ServerUpdatePanel';
import { UpdateNotice } from './UpdateNotice';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Download, Image, KeyRound, LogOut, Mail, Plus, RefreshCw, Search, ShieldCheck, Users, UsersRound } from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type {
  AdminAiProvider,
  AdminOverview,
  AdminTeam,
  AdminUser,
  LoginBranding,
  SsoConfig, LoginMode, OAuthSettings,
} from '../lib/api';
import {
  addAdminTeamMember,
  createAdminTeam,
  createAdminUser, resetPassword,
  deleteAdminAiKey,
  deleteAdminTeam,
  deleteAdminUser,
  fetchAdminAiKeys,
  fetchAdminOverview,
  fetchAdminTeams,
  fetchAdminUsers,
  fetchLoginBranding,
  logout,
  setAdminLoginBranding,
  fetchAdminSsoConfig,
  setAdminSsoConfig,
  setAdminAiKey,
  uploadFile,
} from '../lib/api';
import { useI18n } from '../i18n';
import { AiOutlineOpenAI } from 'react-icons/ai';
import { RiClaudeFill, RiGeminiFill, RiTwitterXFill } from 'react-icons/ri';
import { CustomDropdown } from './CustomDropdown';

/** Safe default: sign-in off, and nobody may self-register. */
const DEFAULT_SSO_CONFIG: SsoConfig = {
  enabled: false,
  allowedDomains: [],
  allowedEmails: [],
  blockedDomains: [],
  blockedEmails: [],
};

function parseAccessList(text: string) {
  const entries = [
    ...new Set(
      text
        .split(/[,\s]+/)
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  return {
    emails: entries.filter((entry) => entry.includes('@') && !entry.startsWith('@')),
    domains: entries
      .filter((entry) => !entry.includes('@') || entry.startsWith('@'))
      .map((entry) => entry.replace(/^@/, '')),
  };
}

function accessListText(emails: string[], domains: string[]): string {
  return [...emails, ...domains.map((domain) => `@${domain}`)].join('\n');
}

const DEFAULT_LOGIN_BRANDING: LoginBranding = {
  logo: '',
  title: 'Quilt',
  description: '',
};

function isLogoImage(value: string): boolean {
  return /^\/uploads\/|^https?:\/\//i.test(value.trim());
}

const sections = [
  ['users', Users], ['teams', UsersRound], ['aiKeys', KeyRound],
  ['loginBranding', Image], ['sso', ShieldCheck], ['updates', Download],
] as const;

export function AdminDashboardPage() {
  const { hash } = useLocation();
  const active = sections.find(([key]) => hash === '#' + key)?.[0] ?? 'users';
  const [query, setQuery] = useState('');
  const [inviting, setInviting] = useState(false);
  const { t } = useI18n();
  const navigate = useNavigate();
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [teams, setTeams] = useState<AdminTeam[]>([]);
  const [providers, setProviders] = useState<AdminAiProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [newEmail, setNewEmail] = useState('');
  const [newName, setNewName] = useState('');

  const [teamName, setTeamName] = useState('');
  const [teamOwnerId, setTeamOwnerId] = useState('');
  const [memberPickByTeam, setMemberPickByTeam] = useState<Record<string, string>>({});
  const [keyInputs, setKeyInputs] = useState<Record<string, string>>({});
  const [keyEditByProvider, setKeyEditByProvider] = useState<Record<string, boolean>>({});
  const [loginBranding, setLoginBranding] = useState<LoginBranding>(DEFAULT_LOGIN_BRANDING);
  const [ssoConfig, setSsoConfig] = useState<SsoConfig>(DEFAULT_SSO_CONFIG);
  const [google, setGoogle] = useState<OAuthSettings>();
  const [mode, setMode] = useState<LoginMode>('google');
  const [resetUser, setResetUser] = useState<AdminUser>();
  const local = ssoConfig.mode === 'local';
  const [whitelistText, setWhitelistText] = useState('');
  const [blacklistText, setBlacklistText] = useState('');
  const logoFileRef = useRef<HTMLInputElement>(null);

  const getProviderIcon = (provider: string) => {
    const key = provider.toLowerCase();
    if (key.includes('openai')) return <AiOutlineOpenAI />;
    if (key.includes('xai') || key.includes('grok') || key.includes('twitterx'))
      return <RiTwitterXFill />;
    if (key.includes('gemini') || key.includes('google')) return <RiGeminiFill />;
    if (key.includes('claude') || key.includes('anthropic')) return <RiClaudeFill />;
    return null;
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [overviewRes, usersRes, teamsRes, providersRes, brandingRes, ssoRes] =
        await Promise.all([
          fetchAdminOverview(),
          fetchAdminUsers(),
          fetchAdminTeams(),
          fetchAdminAiKeys(),
          fetchLoginBranding(),
          fetchAdminSsoConfig(),
        ]);
      setOverview(overviewRes);
      setUsers(usersRes.users);
      setTeams(teamsRes.teams);
      setProviders(providersRes.providers);
      setLoginBranding(brandingRes.branding);
      setSsoConfig(ssoRes.config);
      setGoogle(ssoRes.google);
      setMode(ssoRes.config.mode ?? 'google');
      setWhitelistText(accessListText(ssoRes.config.allowedEmails, ssoRes.config.allowedDomains));
      setBlacklistText(accessListText(ssoRes.config.blockedEmails, ssoRes.config.blockedDomains));
      setTeamOwnerId(current => usersRes.users.some(user => user.id === current)
        ? current : usersRes.users[0]?.id ?? '');
    } catch (e) {
      setError((e instanceof Error && e.message) || t('admin.errorLoadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    load();
  }, [load]);

  const runTask = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await task();
      await load();
    } catch (e) {
      setError((e instanceof Error && e.message) || t('admin.errorActionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newEmail.trim()) return;
    const password = new FormData(e.currentTarget as HTMLFormElement).get('password');
    await runTask(async () => {
      await createAdminUser({ email: newEmail.trim(), name: newName.trim(), password: local ? String(password) : undefined });
      setNewEmail('');
      setNewName('');
      setInviting(false);
      setQuery('');
    });
  };

  const handleDeleteUser = async (user: AdminUser) => {
    if (!window.confirm(t('admin.confirm.deleteUser', { username: user.username }))) return;
    await runTask(async () => {
      await deleteAdminUser(user.id);
    });
  };

  const handleCreateTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!teamName.trim() || !teamOwnerId) return;
    await runTask(async () => {
      await createAdminTeam({ name: teamName.trim(), ownerId: teamOwnerId });
      setTeamName('');
    });
  };

  const handleAddMember = async (teamId: string) => {
    const userId = memberPickByTeam[teamId];
    if (!userId) return;
    await runTask(async () => {
      await addAdminTeamMember(teamId, userId);
      setMemberPickByTeam((prev) => ({ ...prev, [teamId]: '' }));
    });
  };

  const handleDeleteTeam = async (team: AdminTeam) => {
    if (!window.confirm(t('admin.confirm.deleteTeam', { team: team.name }))) return;
    await runTask(async () => {
      await deleteAdminTeam(team.id);
    });
  };

  const handleToggleOrSaveKey = async (provider: string, configured: boolean) => {
    const isEditing = Boolean(keyEditByProvider[provider]);
    if (!isEditing) {
      setKeyEditByProvider((prev) => ({ ...prev, [provider]: true }));
      setKeyInputs((prev) => ({ ...prev, [provider]: '' }));
      return;
    }

    const value = (keyInputs[provider] || '').trim();
    if (!value && !configured) {
      setKeyEditByProvider((prev) => ({ ...prev, [provider]: false }));
      return;
    }

    await runTask(async () => {
      if (value) {
        await setAdminAiKey(provider, value);
      } else {
        await deleteAdminAiKey(provider);
      }
      setKeyInputs((prev) => ({ ...prev, [provider]: '' }));
      setKeyEditByProvider((prev) => ({ ...prev, [provider]: false }));
    });
  };

  const handleSaveSsoConfig = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const options = loginOptions(new FormData(e.currentTarget), mode, google);
    await runTask(async () => {
      const allowed = parseAccessList(whitelistText),
        blocked = parseAccessList(blacklistText);
      const payload: SsoConfig = {
        enabled: mode === 'google',
        allowedDomains: allowed.domains,
        allowedEmails: allowed.emails,
        blockedDomains: blocked.domains,
        blockedEmails: blocked.emails,
      };
      const result = await setAdminSsoConfig({ ...payload, ...options });
      setSsoConfig(result.config);
      // Reflect the server's normalized list back into the field so the
      // operator sees exactly what was stored.
      setWhitelistText(accessListText(result.config.allowedEmails, result.config.allowedDomains));
      setBlacklistText(accessListText(result.config.blockedEmails, result.config.blockedDomains));
    });
  };

  const handleSaveLoginBranding = async (e: React.FormEvent) => {
    e.preventDefault();
    await runTask(async () => {
      const result = await setAdminLoginBranding(loginBranding);
      setLoginBranding(result.branding);
    });
  };

  const handleUploadLogoFile = async (file: File) => {
    if (!file.type.startsWith('image/')) {
      setError(t('settings.imageUploadFailed'));
      return;
    }
    const payload = { ...loginBranding };
    await runTask(async () => {
      const uploaded = await uploadFile(file, 'branding');
      payload.logo = uploaded.url;
      const result = await setAdminLoginBranding(payload);
      setLoginBranding(result.branding);
    });
  };

  const handleLogoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await handleUploadLogoFile(file);
  };

  const handleLogout = async () => {
    try {
      await logout();
    } catch (e) {
      setError((e instanceof Error && e.message) || t('admin.errorActionFailed'));
      return;
    }
    window.location.href = '/login';
  };

  if (loading) {
    return <div className="admin-dashboard-loading">{t('admin.loading')}</div>;
  }

  const filter = query.trim().toLowerCase();
  const visibleUsers = users.filter(user => [user.name, user.username, user.email]
    .some(value => value?.toLowerCase().includes(filter)));
  const metrics = [
    ['users', Users, overview?.counts.users],
    ['teams', UsersRound, overview?.counts.teams],
    ['pendingInvites', Mail, overview?.counts.pendingInvites],
    ['aiKeys', KeyRound, overview?.counts.configuredProviders],
  ] as const;

  return (
    <div className="admin-dashboard-page">
      <header className="admin-dashboard-header">
        <button onClick={() => navigate('/')} aria-label={t('admin.backToSite')}>
          <ArrowLeft size={16} /><span>{t('admin.backToSite')}</span>
        </button>
        <div className="admin-dashboard-actions">
          {active !== 'updates' && <>
            <UpdateNotice />
            <button onClick={() => navigate('#updates')}>{t('update.check')}</button>
          </>}
          <button onClick={load} disabled={busy} aria-label={t('admin.refresh')} title={t('admin.refresh')}>
            <RefreshCw size={15} />
          </button>
          <button onClick={handleLogout} aria-label={t('admin.logout')} title={t('admin.logout')}>
            <LogOut size={16} /><span>{t('admin.logout')}</span>
          </button>
        </div>
      </header>
      <main className="admin-dashboard-shell">
        <div className="admin-heading">
          <h1>{t('admin.title')}</h1>
          <span><ShieldCheck size={15} />{overview?.admin.username}</span>
        </div>
        <dl className="admin-dashboard-cards">
          {metrics.map(([key, Icon, count]) => (
            <div key={key}>
              <dt><Icon size={16} />{t('admin.cards.' + key)}</dt>
              <dd>{count ?? '—'}</dd>
            </div>
          ))}
        </dl>
        <nav className="admin-nav" aria-label={t('admin.title')}>
          {sections.map(([key, Icon]) => (
            <Link key={key} to={'#' + key} aria-current={active === key ? 'page' : undefined}>
              <Icon size={16} />{t('admin.sections.' + key)}
            </Link>
          ))}
        </nav>
        {busy && <div className="admin-dashboard-busy" role="status">{t('admin.busy')}</div>}
        {error && <div className="admin-dashboard-error" role="alert">{error}</div>}

        {active === 'updates' && <ServerUpdatePanel />}
        {active === 'users' && (
          <section className="admin-panel">
            <div className="admin-user-tools">
              <h2>{t('admin.sections.users')}</h2>
              <label className="admin-search">
                <Search size={16} />
                <input type="search" value={query} onChange={e => setQuery(e.target.value)}
                  aria-label={t('admin.search')} placeholder={t('admin.search')} />
              </label>
              <button className="admin-primary" aria-expanded={inviting} onClick={() => { setResetUser(undefined); setInviting(!inviting); }}>
                <Plus size={15} />{t(local ? 'authMode.createUser' : 'admin.invite')}
              </button>
            </div>
            {inviting && <form className="admin-inline-form admin-invite" onSubmit={handleCreateUser}>
              <input
                type="email" required autoFocus
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                placeholder={t('admin.placeholder.email')}
              />
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={t('admin.placeholder.nameOptional')}
              />
              {local && <input type="password" name="password" required minLength={12} maxLength={256}
                autoComplete="new-password" aria-label={t('authMode.temporary')} placeholder={t('authMode.temporaryHint')} />}
              <button type="submit" disabled={busy}>
                {t('admin.actions.create')}
              </button>
            </form>}
            {local && resetUser && <form className="admin-inline-form admin-invite" key={resetUser.id}
              onSubmit={event => {
                event.preventDefault();
                const password = String(new FormData(event.currentTarget).get('password'));
                void runTask(async () => {
                  await resetPassword(resetUser.id, password);
                  setResetUser(undefined);
                });
              }}>
              <span>{resetUser.email}</span>
              <input type="password" required minLength={12} maxLength={256} autoFocus autoComplete="new-password"
                name="password" aria-label={t('authMode.temporary')} placeholder={t('authMode.temporaryHint')} />
              <button type="button" onClick={() => setResetUser(undefined)}>{t('authMode.cancel')}</button>
              <button type="submit" disabled={busy}>{t('admin.actions.save')}</button>
            </form>}
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>{t('admin.table.name')}</th>
                    <th>{t('admin.table.email')}</th>
                    <th>{t('admin.table.status')}</th>
                    <th>{t('admin.table.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleUsers.map(user => (
                    <tr key={user.id}>
                      <td>
                        <div className="admin-identity">
                          <span className="admin-avatar">{(user.name || user.username).slice(0, 1).toUpperCase()}</span>
                          <div>
                            <strong>{user.name || user.username}</strong>
                            {user.isDefaultAdmin && <ShieldCheck size={14} aria-label={t('workspace.admin')} />}
                            <small>@{user.username}</small>
                          </div>
                        </div>
                      </td>
                      <td>{user.email || '—'}</td>
                      <td className="admin-status">
                        {local ? t(user.activated ? 'authMode.active' : user.hasPassword ? 'authMode.temporary' : 'authMode.needsPassword')
                          : t(user.activated ? 'admin.status.active' : 'admin.status.invited')}
                      </td>
                      <td>
                        {user.isDefaultAdmin ? t('workspace.admin') : (
                          <div className="admin-table-actions">
                            {local && <button type="button" onClick={() => { setInviting(false); setResetUser(user); }}>
                              {t(user.hasPassword ? 'authMode.reset' : 'authMode.assign')}
                            </button>}
                            <button onClick={() => handleDeleteUser(user)} disabled={busy}>
                              {t('admin.actions.delete')}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                  {!visibleUsers.length && <tr><td colSpan={4}>{t('admin.noResults')}</td></tr>}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {active === 'teams' && (
          <section className="admin-panel">
            <h2>{t('admin.sections.teams')}</h2>
            <form className="admin-inline-form" onSubmit={handleCreateTeam}>
              <input
                value={teamName}
                onChange={(e) => setTeamName(e.target.value)}
                placeholder={t('admin.placeholder.teamName')}
              />
              <CustomDropdown
                value={teamOwnerId}
                onChange={setTeamOwnerId}
                placeholder={t('admin.placeholder.ownerSelect')}
                className="admin-dropdown"
                options={[
                  { value: '', label: t('admin.placeholder.ownerSelect') },
                  ...users.map((u) => ({ value: u.id, label: u.username })),
                ]}
              />
              <button type="submit" disabled={busy}>
                {t('admin.actions.createTeam')}
              </button>
            </form>

            {teams.map((team) => (
              <div key={team.id} className="admin-team-card">
                <div className="admin-team-top">
                  <div>
                    <strong>{team.name}</strong>
                    <span>
                      {t('admin.ownerLabel', { owner: team.ownerUsername || team.ownerId || '-' })}
                    </span>
                  </div>
                  <button onClick={() => handleDeleteTeam(team)} disabled={busy || team.isDefault}>
                    {t('admin.actions.deleteTeam')}
                  </button>
                </div>
                <div className="admin-team-members">
                  {team.memberDetails.length === 0
                    ? t('admin.team.noMembers')
                    : team.memberDetails.map((m) => m.username).join(', ')}
                </div>
                <div className="admin-inline-form">
                  <CustomDropdown
                    value={memberPickByTeam[team.id] || ''}
                    onChange={(value) =>
                      setMemberPickByTeam((prev) => ({ ...prev, [team.id]: value }))
                    }
                    placeholder={t('admin.placeholder.addMember')}
                    className="admin-dropdown"
                    options={[
                      { value: '', label: t('admin.placeholder.addMember') },
                      ...users
                        .filter((u) => !team.members.includes(u.id))
                        .map((u) => ({ value: u.id, label: u.username })),
                    ]}
                  />
                  <button onClick={() => handleAddMember(team.id)} disabled={busy}>
                    {t('admin.actions.addMember')}
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        {active === 'aiKeys' && (
          <section className="admin-panel">
            <h2>{t('admin.sections.aiKeys')}</h2>
            <p className="admin-note">{t('admin.ai.clearToDelete')}</p>
            <div className="admin-ai-grid">
              {providers.map((provider) => {
                const isEditing = Boolean(keyEditByProvider[provider.provider]);
                const value = isEditing
                  ? keyInputs[provider.provider] || ''
                  : provider.configured
                    ? provider.masked
                    : '';

                return (
                  <div key={provider.provider} className="admin-ai-item">
                    <div className="admin-ai-head">
                      <div className="admin-ai-provider">
                        <span className="admin-ai-provider-icon" aria-hidden="true">
                          {getProviderIcon(provider.provider)}
                        </span>
                        <strong>{provider.provider}</strong>
                      </div>
                      {provider.configured && <span>{provider.masked}</span>}
                    </div>
                    <div className="admin-inline-form is-single-line">
                      <input
                        type={isEditing ? 'password' : 'text'}
                        value={value}
                        onChange={(e) =>
                          setKeyInputs((prev) => ({ ...prev, [provider.provider]: e.target.value }))
                        }
                        placeholder={
                          isEditing ? t('admin.placeholder.newApiKey') : t('admin.ai.clickEdit')
                        }
                        disabled={!isEditing || busy}
                      />
                      <div className="admin-inline-actions">
                        <button
                          onClick={() =>
                            handleToggleOrSaveKey(provider.provider, provider.configured)
                          }
                          disabled={busy}
                        >
                          {isEditing ? t('admin.actions.save') : t('admin.actions.edit')}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {active === 'loginBranding' && (
          <section className="admin-panel">
            <h2>{t('admin.sections.loginBranding')}</h2>
            <p className="admin-note">{t('admin.note.loginBranding')}</p>
            <form
              className="admin-inline-form admin-login-branding-form"
              onSubmit={handleSaveLoginBranding}
            >
              <div className="admin-login-branding-row">
                <button
                  type="button"
                  className={`admin-login-branding-logo${isLogoImage(loginBranding.logo) ? ' has-image' : ''}`}
                  onClick={() => logoFileRef.current?.click()}
                  disabled={busy}
                  aria-label={t('admin.actions.uploadLogo')}
                  title={t('admin.actions.uploadLogo')}
                >
                  {isLogoImage(loginBranding.logo) ? (
                    <img src={loginBranding.logo} alt={t('login.logoAlt')} />
                  ) : (
                    loginBranding.logo || 'Q'
                  )}
                  <span className="admin-login-branding-logo-overlay" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
                      <path
                        d="M14.5 2.5l3 3L6 17H3v-3L14.5 2.5z"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                      <path
                        d="M12 5l3 3"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                      />
                    </svg>
                  </span>
                </button>
                <input
                  value={loginBranding.title}
                  onChange={(e) => setLoginBranding((prev) => ({ ...prev, title: e.target.value }))}
                  placeholder={t('admin.placeholder.loginTitle')}
                  maxLength={60}
                />
              </div>
              {/* The description row deliberately has no logo button: there is one
                  logo, and the copy of this control that used to sit here opened
                  the same file picker as the one above it. */}
              <div className="admin-login-branding-row is-full">
                <input
                  value={loginBranding.description}
                  onChange={(e) =>
                    setLoginBranding((prev) => ({ ...prev, description: e.target.value }))
                  }
                  placeholder={t('admin.placeholder.loginDescription')}
                  maxLength={160}
                />
              </div>
              <input
                ref={logoFileRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={handleLogoFileChange}
              />
              <button className="admin-login-branding-save" type="submit" disabled={busy}>
                {t('admin.actions.save')}
              </button>
            </form>
          </section>
        )}

        {active === 'sso' && (
          <section className="admin-panel">
            <h2>{t('admin.sections.sso')}</h2>
            <form className="admin-inline-form admin-sso-form" onSubmit={handleSaveSsoConfig}>
              <LoginFields current={local ? 'local' : 'google'} mode={mode} onChange={setMode}
                stored={google} callbackUrl={google?.callbackUrl ?? ''} />
              <div className="admin-access-lists">
                {mode === 'google' && <label className="admin-sso-field">
                  <span className="admin-sso-label">{t('admin.sso.whitelist')}</span>
                  <textarea
                    aria-label={t('admin.sso.whitelist')}
                    value={whitelistText}
                    onChange={(e) => setWhitelistText(e.target.value)}
                    placeholder={t('admin.placeholder.accessList')}
                    rows={5}
                    disabled={busy}
                  />
                  <span className="admin-note">{t('admin.note.whitelist')}</span>
                </label>}
                <label className="admin-sso-field">
                  <span className="admin-sso-label">{t('admin.sso.blacklist')}</span>
                  <textarea
                    aria-label={t('admin.sso.blacklist')}
                    value={blacklistText}
                    onChange={(e) => setBlacklistText(e.target.value)}
                    placeholder={t('admin.placeholder.accessList')}
                    rows={5}
                    disabled={busy}
                  />
                  <span className="admin-note">{t('admin.note.blacklist')}</span>
                </label>
              </div>

              <button className="admin-login-branding-save" type="submit" disabled={busy}>
                {t('admin.actions.save')}
              </button>
            </form>
          </section>
        )}
      </main>
    </div>
  );
}
