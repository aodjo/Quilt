import { useCallback, useEffect, useRef, useState } from 'react';
import type { AdminAiProvider, AdminOverview, AdminTeam, AdminUser, LoginBranding, SsoConfig } from '../lib/api';
import {
  addAdminTeamMember,
  createAdminTeam,
  createAdminUser,
  deleteAdminAiKey,
  deleteAdminTeam,
  deleteAdminUser,
  fetchAdminAiKeys,
  fetchAdminOverview,
  fetchAdminTeams,
  fetchAdminUsers,
  fetchLoginBranding,
  logout,
  resetAdminUserPassword,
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
import { InputModal } from './Modal';

/** Characters used for suggested passwords; visually ambiguous ones are omitted. */
const PASSWORD_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Suggests a random password that satisfies the server's minimum length.
 *
 * The admin sees it in the reset dialog and can copy it or type their own;
 * pre-filling a fixed well-known value would recreate the default-credential
 * problem the server-side random seed exists to prevent.
 */
function suggestPassword(): string {
  const bytes = new Uint32Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, n => PASSWORD_ALPHABET[n % PASSWORD_ALPHABET.length]).join('');
}

/** Safe default: sign-in off, and nobody may self-register. */
const DEFAULT_SSO_CONFIG: SsoConfig = {
  enabled: false,
  allowedDomains: [],
};

/**
 * Turns the comma-separated domain field into a clean list.
 *
 * Lowercased and de-duplicated, with a leading '@' or protocol tolerated
 * because operators paste both.
 */
function parseDomains(text: string): string[] {
  const seen = new Set<string>();
  for (const raw of text.split(/[,\s]+/)) {
    const d = raw.trim().toLowerCase().replace(/^@/, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (d) seen.add(d);
  }
  return [...seen];
}

const DEFAULT_LOGIN_BRANDING: LoginBranding = {
  logo: '',
  title: 'Quilt',
  description: '',
};

function isLogoImage(value: string): boolean {
  return /^\/uploads\/|^https?:\/\//i.test(value.trim());
}

export function AdminDashboardPage() {
  const { t } = useI18n();
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [teams, setTeams] = useState<AdminTeam[]>([]);
  const [providers, setProviders] = useState<AdminAiProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newName, setNewName] = useState('');

  const [teamName, setTeamName] = useState('');
  const [teamOwnerId, setTeamOwnerId] = useState('');
  const [memberPickByTeam, setMemberPickByTeam] = useState<Record<string, string>>({});
  const [keyInputs, setKeyInputs] = useState<Record<string, string>>({});
  const [keyEditByProvider, setKeyEditByProvider] = useState<Record<string, boolean>>({});
  const [resetPasswordTarget, setResetPasswordTarget] = useState<AdminUser | null>(null);
  const [resetPasswordSuggestion, setResetPasswordSuggestion] = useState('');
  const [loginBranding, setLoginBranding] = useState<LoginBranding>(DEFAULT_LOGIN_BRANDING);
  const [ssoConfig, setSsoConfig] = useState<SsoConfig>(DEFAULT_SSO_CONFIG);
  // Kept as raw text while editing so a half-typed domain is not reformatted
  // out from under the cursor; parsed into the list only on save.
  const [ssoDomainsText, setSsoDomainsText] = useState('');
  const logoFileRef = useRef<HTMLInputElement>(null);

  const getProviderIcon = (provider: string) => {
    const key = provider.toLowerCase();
    if (key.includes('openai')) return <AiOutlineOpenAI />;
    if (key.includes('xai') || key.includes('grok') || key.includes('twitterx')) return <RiTwitterXFill />;
    if (key.includes('gemini') || key.includes('google')) return <RiGeminiFill />;
    if (key.includes('claude') || key.includes('anthropic')) return <RiClaudeFill />;
    return null;
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [overviewRes, usersRes, teamsRes, providersRes, brandingRes, ssoRes] = await Promise.all([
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
      setSsoDomainsText(ssoRes.config.allowedDomains.join(', '));
      if (!teamOwnerId && usersRes.users.length > 0) {
        setTeamOwnerId(usersRes.users[0].id);
      }
    } catch (e: any) {
      setError(e?.message || t('admin.errorLoadFailed'));
    } finally {
      setLoading(false);
    }
  }, [teamOwnerId, t]);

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
    } catch (e: any) {
      setError(e?.message || t('admin.errorActionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUsername.trim() || !newPassword.trim()) return;
    await runTask(async () => {
      await createAdminUser({
        username: newUsername.trim(),
        password: newPassword,
        name: newName.trim(),
      });
      setNewUsername('');
      setNewPassword('');
      setNewName('');
    });
  };

  const handleOpenResetPasswordModal = (user: AdminUser) => {
    setResetPasswordSuggestion(suggestPassword());
    setResetPasswordTarget(user);
  };

  const handleConfirmResetPassword = async (newPassword: string) => {
    if (!resetPasswordTarget) return;
    await runTask(async () => {
      await resetAdminUserPassword(resetPasswordTarget.id, newPassword);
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
      setMemberPickByTeam(prev => ({ ...prev, [teamId]: '' }));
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
      setKeyEditByProvider(prev => ({ ...prev, [provider]: true }));
      setKeyInputs(prev => ({ ...prev, [provider]: '' }));
      return;
    }

    const value = (keyInputs[provider] || '').trim();
    if (!value && !configured) {
      setKeyEditByProvider(prev => ({ ...prev, [provider]: false }));
      return;
    }

    await runTask(async () => {
      if (value) {
        await setAdminAiKey(provider, value);
      } else {
        await deleteAdminAiKey(provider);
      }
      setKeyInputs(prev => ({ ...prev, [provider]: '' }));
      setKeyEditByProvider(prev => ({ ...prev, [provider]: false }));
    });
  };

  const handleSaveSsoConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    await runTask(async () => {
      const payload: SsoConfig = {
        enabled: ssoConfig.enabled,
        allowedDomains: parseDomains(ssoDomainsText),
      };
      const result = await setAdminSsoConfig(payload);
      setSsoConfig(result.config);
      // Reflect the server's normalized list back into the field so the
      // operator sees exactly what was stored.
      setSsoDomainsText(result.config.allowedDomains.join(', '));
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
      const uploaded = await uploadFile(file);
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
    } catch {}
    window.location.href = '/login';
  };

  if (loading) {
    return <div className="admin-dashboard-loading">{t('admin.loading')}</div>;
  }

  return (
    <div className="admin-dashboard-page">
      <div className="admin-dashboard-shell">
        <header className="admin-dashboard-header">
          <div>
            <h1>{t('admin.title')}</h1>
            <p>{t('admin.subtitle', { username: overview?.admin?.username || 'admin' })}</p>
          </div>
          <div className="admin-dashboard-actions">
            <button onClick={load} disabled={busy}>{t('admin.refresh')}</button>
            <button onClick={handleLogout}>{t('admin.logout')}</button>
          </div>
        </header>

        {busy && <div className="admin-dashboard-busy">{t('admin.busy')}</div>}
        {error && <div className="admin-dashboard-error">{error}</div>}

        <section className="admin-dashboard-cards">
          <div className="admin-card"><strong>{t('admin.cards.users')}</strong><span>{overview?.counts.users ?? 0}</span></div>
          <div className="admin-card"><strong>{t('admin.cards.teams')}</strong><span>{overview?.counts.teams ?? 0}</span></div>
          <div className="admin-card"><strong>{t('admin.cards.pendingInvites')}</strong><span>{overview?.counts.pendingInvites ?? 0}</span></div>
          <div className="admin-card"><strong>{t('admin.cards.aiKeys')}</strong><span>{overview?.counts.configuredProviders ?? 0}</span></div>
        </section>

        <div className="admin-panel-grid">
          <section className="admin-panel">
            <h2>{t('admin.sections.users')}</h2>
            <form className="admin-inline-form is-single-line" onSubmit={handleCreateUser}>
              <input value={newUsername} onChange={e => setNewUsername(e.target.value)} placeholder={t('admin.placeholder.username')} />
              <input value={newPassword} onChange={e => setNewPassword(e.target.value)} placeholder={t('admin.placeholder.password')} />
              <input value={newName} onChange={e => setNewName(e.target.value)} placeholder={t('admin.placeholder.nameOptional')} />
              <button type="submit" disabled={busy}>{t('admin.actions.create')}</button>
            </form>
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>{t('admin.table.username')}</th>
                    <th>{t('admin.table.name')}</th>
                    <th>{t('admin.table.passwordChange')}</th>
                    <th>{t('admin.table.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((user) => (
                    <tr key={user.id}>
                      <td>{user.username}{user.isDefaultAdmin ? ` ${t('admin.defaultAdminSuffix')}` : ''}</td>
                      <td>{user.name || '-'}</td>
                      <td>{user.mustChangePassword ? t('admin.yes') : t('admin.no')}</td>
                      <td>
                        <div className="admin-table-actions">
                          <button onClick={() => handleOpenResetPasswordModal(user)} disabled={busy}>{t('admin.actions.resetPassword')}</button>
                          <button onClick={() => handleDeleteUser(user)} disabled={busy || user.isDefaultAdmin}>{t('admin.actions.delete')}</button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="admin-panel">
            <h2>{t('admin.sections.teams')}</h2>
            <form className="admin-inline-form" onSubmit={handleCreateTeam}>
              <input value={teamName} onChange={e => setTeamName(e.target.value)} placeholder={t('admin.placeholder.teamName')} />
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
              <button type="submit" disabled={busy}>{t('admin.actions.createTeam')}</button>
            </form>

            {teams.map((team) => (
              <div key={team.id} className="admin-team-card">
                <div className="admin-team-top">
                  <div>
                    <strong>{team.name}</strong>
                    <span>{t('admin.ownerLabel', { owner: team.ownerUsername || team.ownerId || '-' })}</span>
                  </div>
                  <button onClick={() => handleDeleteTeam(team)} disabled={busy}>{t('admin.actions.deleteTeam')}</button>
                </div>
                <div className="admin-team-members">
                  {team.memberDetails.length === 0 ? t('admin.team.noMembers') : team.memberDetails.map(m => m.username).join(', ')}
                </div>
                <div className="admin-inline-form">
                  <CustomDropdown
                    value={memberPickByTeam[team.id] || ''}
                    onChange={(value) => setMemberPickByTeam(prev => ({ ...prev, [team.id]: value }))}
                    placeholder={t('admin.placeholder.addMember')}
                    className="admin-dropdown"
                    options={[
                      { value: '', label: t('admin.placeholder.addMember') },
                      ...users
                        .filter((u) => !team.members.includes(u.id))
                        .map((u) => ({ value: u.id, label: u.username })),
                    ]}
                  />
                  <button onClick={() => handleAddMember(team.id)} disabled={busy}>{t('admin.actions.addMember')}</button>
                </div>
              </div>
            ))}
          </section>
        </div>

        <section className="admin-panel">
          <h2>{t('admin.sections.aiKeys')}</h2>
          <p className="admin-note">{t('admin.ai.clearToDelete')}</p>
          <div className="admin-ai-grid">
            {providers.map((provider) => {
              const isEditing = Boolean(keyEditByProvider[provider.provider]);
              const value = isEditing
                ? (keyInputs[provider.provider] || '')
                : (provider.configured ? provider.masked : '');

              return (
                <div key={provider.provider} className="admin-ai-item">
                  <div className="admin-ai-head">
                    <div className="admin-ai-provider">
                      <span className="admin-ai-provider-icon" aria-hidden="true">{getProviderIcon(provider.provider)}</span>
                      <strong>{provider.provider}</strong>
                    </div>
                    {provider.configured && <span>{provider.masked}</span>}
                  </div>
                  <div className="admin-inline-form is-single-line">
                    <input
                      value={value}
                      onChange={(e) => setKeyInputs(prev => ({ ...prev, [provider.provider]: e.target.value }))}
                      placeholder={isEditing ? t('admin.placeholder.newApiKey') : t('admin.ai.clickEdit')}
                      disabled={!isEditing || busy}
                    />
                    <div className="admin-inline-actions">
                      <button onClick={() => handleToggleOrSaveKey(provider.provider, provider.configured)} disabled={busy}>
                        {isEditing ? t('admin.actions.save') : t('admin.actions.edit')}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section className="admin-panel">
          <h2>{t('admin.sections.loginBranding')}</h2>
          <p className="admin-note">{t('admin.note.loginBranding')}</p>
          <form className="admin-inline-form admin-login-branding-form" onSubmit={handleSaveLoginBranding}>
            <div className="admin-login-branding-row">
              <button
                type="button"
                className={`admin-login-branding-logo${isLogoImage(loginBranding.logo) ? ' has-image' : ''}`}
                onClick={() => logoFileRef.current?.click()}
                disabled={busy}
                aria-label={t('admin.actions.uploadLogo')}
                title={t('admin.actions.uploadLogo')}
              >
                {isLogoImage(loginBranding.logo)
                  ? <img src={loginBranding.logo} alt={t('login.logoAlt')} />
                  : (loginBranding.logo || 'Q')}
                <span className="admin-login-branding-logo-overlay" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
                    <path d="M14.5 2.5l3 3L6 17H3v-3L14.5 2.5z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M12 5l3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </span>
              </button>
              <input
                value={loginBranding.title}
                onChange={(e) => setLoginBranding(prev => ({ ...prev, title: e.target.value }))}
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
                onChange={(e) => setLoginBranding(prev => ({ ...prev, description: e.target.value }))}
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
            <button className="admin-login-branding-save" type="submit" disabled={busy}>{t('admin.actions.save')}</button>
          </form>
        </section>

        <section className="admin-panel">
          <h2>{t('admin.sections.sso')}</h2>
          <p className="admin-note">{t('admin.note.sso')}</p>
          <form className="admin-inline-form admin-sso-form" onSubmit={handleSaveSsoConfig}>
            <label className="admin-sso-toggle">
              <input
                type="checkbox"
                checked={ssoConfig.enabled}
                onChange={(e) => setSsoConfig(prev => ({ ...prev, enabled: e.target.checked }))}
                disabled={busy}
              />
              <span>{t('admin.sso.enable')}</span>
            </label>

            <label className="admin-sso-field">
              <span className="admin-sso-label">{t('admin.sso.allowedDomains')}</span>
              <input
                value={ssoDomainsText}
                onChange={(e) => setSsoDomainsText(e.target.value)}
                placeholder={t('admin.placeholder.ssoDomains')}
                disabled={busy || !ssoConfig.enabled}
              />
            </label>

            {/* The empty case is the one an operator can get wrong, so it is
                stated rather than left to be inferred from a blank field. */}
            <p className="admin-note">
              {parseDomains(ssoDomainsText).length === 0
                ? t('admin.note.ssoDomainsEmpty')
                : t('admin.note.ssoDomainsSet')}
            </p>
            <p className="admin-note">{t('admin.note.ssoLinking')}</p>

            <button className="admin-login-branding-save" type="submit" disabled={busy}>{t('admin.actions.save')}</button>
          </form>
        </section>

        <section className="admin-panel">
          <h2>{t('admin.sections.opsGuide')}</h2>
          <p className="admin-note">
            {t('admin.note.passwordPolicy')}
          </p>
          <p className="admin-note">{t('admin.note.defaultAdminProtected')}</p>
        </section>

        <InputModal
          open={Boolean(resetPasswordTarget)}
          title={t('admin.prompt.newPassword')}
          placeholder={t('admin.placeholder.password')}
          defaultValue={resetPasswordSuggestion}
          onConfirm={handleConfirmResetPassword}
          onClose={() => setResetPasswordTarget(null)}
        />
      </div>
    </div>
  );
}


