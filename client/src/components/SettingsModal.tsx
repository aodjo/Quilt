import { useState, useRef, useEffect, useId, type ReactNode } from 'react';
import { Modal } from './Modal';
import { useAppContext } from '../App';
import * as api from '../lib/api';
import { UnlockMethods } from './UnlockMethods';
import { useI18n } from '../i18n';
import { Building2, House, Search, ShieldCheck, UserRound, UsersRound } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { ManageWorkspace, useWorkspaces } from '../workspaces';
import { WorkspaceContentSearch } from './WorkspaceContentSearch';
import { WorkspaceRetention } from './WorkspaceRetention';
import { WorkspacePageAnalyticsSettings } from './WorkspacePageAnalyticsSettings';
import { AccountPageViewSettings } from './PageAnalytics';
import './workspace-admin-settings.css';

interface Props {
  open: boolean;
  onClose: () => void;
}

const settingsIcons = {
  account: UserRound, general: Building2, people: UsersRound, teamspaces: House,
  security: ShieldCheck, 'content-search': Search,
};
type Section = keyof typeof settingsIcons;

function WorkspaceSettingsSections({ workspace, onClose, children }: {
  workspace: api.Workspace;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const { refresh } = useWorkspaces();
  const { teams, user } = useAppContext();
  const navigate = useNavigate();
  const [section, setSection] = useState<Section>('account');
  const [query, setQuery] = useState('');
  const allowed = (key: Section) => key === 'account' || workspace.role === 'owner' ||
    (workspace.role === 'member' && (key === 'people' || key === 'teamspaces' || key === 'general'));
  const sections = (Object.keys(settingsIcons) as Section[]).filter(key =>
    allowed(key) && t(`workspace.settings.${key}`).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const groups: [string, Section[]][] = [
    [t('workspace.settings.account'), ['account']],
    [t('workspace.label'), ['general', 'people']],
    [t('workspace.admin'), ['teamspaces', 'security', 'content-search']],
  ];
  return <>
    <nav className="workspace-settings-navigation" aria-label={t('workspace.manage')}>
      <label><Search size={15} aria-hidden="true" />
        <input type="search" value={query} aria-label={t('workspace.searchSettings')}
          placeholder={t('workspace.searchSettings')} onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && sections.length) setSection(sections[0]);
          }} />
      </label>
      {groups.map(([label, keys]) => {
        const visible = keys.filter(key => sections.includes(key));
        return visible.length > 0 && <div key={label}>
          <strong>{label}</strong>
          {visible.map(key => {
            const Icon = settingsIcons[key];
            return <button key={key} type="button" data-workspace-settings-tab={key}
              aria-current={section === key ? 'page' : undefined} onClick={() => setSection(key)}>
              <Icon size={17} strokeWidth={1.6} aria-hidden="true" />
              {key === 'account' ? user?.name || user?.username : t(`workspace.settings.${key}`)}
            </button>;
          })}
        </div>;
      })}
    </nav>
    <div className="workspace-settings-scroll" key={section}>
      <div className="workspace-settings-content">
        <h1>{t(`workspace.settings.${section}`)}</h1>
        {section === 'account' && children}
        {section === 'people' && <p>{t('workspace.peopleDescription')}</p>}
        {(section === 'general' || section === 'people') && <ManageWorkspace workspace={workspace}
          section={section} onClose={onClose} onChanged={() => refresh()}
          onLeft={async () => { onClose(); await refresh(); navigate('/'); }} />}
        {section === 'teamspaces' && <ul className="workspace-members">
          {teams.map(team => <li key={team.id}><House size={18} aria-hidden="true" />
            <div><strong>{team.name}</strong><span>{t('workspace.memberCount', { count: team.members.length })}</span></div>
            {team.isDefault && <small>{t('workspace.defaultTeam')}</small>}
          </li>)}
        </ul>}
        {section === 'general' && workspace.role === 'owner' && <WorkspacePageAnalyticsSettings workspaceId={workspace.id} />}
        {section === 'security' && <WorkspaceRetention workspaceId={workspace.id} workspaceName={workspace.name} />}
        {section === 'content-search' && <WorkspaceContentSearch workspaceId={workspace.id} workspaceName={workspace.name} onClose={onClose} />}
      </div>
    </div>
  </>;
}

export function SettingsModal({ open, onClose }: Props) {
  const titleId = useId();
  const { locale, setLocale, t } = useI18n();
  const { user, refreshUser } = useAppContext();
  const workspace = useWorkspaces();
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [profileImage, setProfileImage] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const messageTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const dragCounter = useRef(0);

  const showMessage = (msg: { type: 'success' | 'error'; text: string }) => {
    clearTimeout(messageTimer.current);
    setMessage(msg);
    if (msg.type === 'success') {
      messageTimer.current = setTimeout(() => setMessage(null), 3000);
    }
  };

  // Reset form when modal opens
  useEffect(() => {
    if (open && user) {
      setUsername(user.username);
      setName(user.name || '');
      setProfileImage(user.profileImage || '');
      setMessage(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleAvatarClick = () => {
    fileRef.current?.click();
  };

  const uploadImage = async (file: File) => {
    try {
      const { url } = await api.uploadFile(file, 'profile');
      setProfileImage(url);
    } catch (err) {
      showMessage({ type: 'error', text: err instanceof Error && err.message ? err.message : t('settings.imageUploadFailed') });
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (!file || !file.type.startsWith('image/')) return;
    await uploadImage(file);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await uploadImage(file);
    e.target.value = '';
  };

  const handleSaveProfile = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const result = await api.updateProfile({ username, name, profileImage });
      setUsername(result.user.username);
      refreshUser();
      showMessage({ type: 'success', text: t('settings.profileSaved') });
    } catch (err) {
      showMessage({ type: 'error', text: err instanceof Error && err.message ? err.message : t('settings.profileSaveFailed') });
    } finally {
      setSaving(false);
    }
  };

  if (!user) return null;

  const profileDirty =
    username !== user.username ||
    name !== (user.name || '') ||
    profileImage !== (user.profileImage || '');

  return (
    <Modal open={open} onClose={onClose}>
      <div className="settings-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="settings-header">
          <div className="modal-title" id={titleId}>{t('settings.title')}</div>
          <button type="button" className="settings-close" aria-label={t('publish.close')} onClick={onClose}>
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path
                d="M1 1l12 12M13 1L1 13"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <WorkspaceSettingsSections key={`${user.id}:${workspace.active.id}:${workspace.active.role}`} workspace={workspace.active} onClose={onClose}>
          {message && (
            <div
              className={`settings-message ${message.type}`}
              role={message.type === 'error' ? 'alert' : 'status'}
            >
              {message.text}
            </div>
          )}

          {/* Profile section */}
          <div className="settings-section">
            <div className="settings-profile-row">
              <div className="settings-avatar-col">
                <div
                  className={`settings-avatar${dragging ? ' dragging' : ''}`}
                  onClick={handleAvatarClick}
                  onDragEnter={(e) => {
                    e.preventDefault();
                    dragCounter.current++;
                    setDragging(true);
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                  }}
                  onDragLeave={() => {
                    dragCounter.current--;
                    if (dragCounter.current <= 0) {
                      dragCounter.current = 0;
                      setDragging(false);
                    }
                  }}
                  onDrop={(e) => {
                    dragCounter.current = 0;
                    handleDrop(e);
                  }}
                >
                  {profileImage ? (
                    <img src={profileImage} alt={t('settings.profileAlt')} />
                  ) : (
                    <div className="settings-avatar-placeholder">
                      {(name || user.username || '?')[0].toUpperCase()}
                    </div>
                  )}
                  <div className="settings-avatar-overlay">
                    <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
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
                  </div>
                </div>
                {profileImage && (
                  <button className="settings-avatar-remove" onClick={() => setProfileImage('')}>
                    {t('settings.removeImage')}
                  </button>
                )}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={handleFileChange}
              />
              <div className="settings-profile-fields">
                <div className="settings-field">
                  <label className="settings-label" htmlFor="profile-username">
                    {t('settings.idLabel')}
                  </label>
                  <input
                    id="profile-username"
                    name="username"
                    className="settings-input"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    disabled={saving}
                    maxLength={32}
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    aria-describedby="profile-username-hint"
                  />
                  <span id="profile-username-hint" className="settings-hint">
                    {t('settings.usernameHint')}
                  </span>
                </div>
                <div className="settings-field">
                  <label className="settings-label">{t('settings.displayNameLabel')}</label>
                  <input
                    className="settings-input"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t('settings.displayNamePlaceholder')}
                  />
                </div>
              </div>
            </div>

            <button
              className="settings-save-btn"
              onClick={handleSaveProfile}
              disabled={saving || !profileDirty}
            >
              {saving ? t('settings.saving') : t('settings.saveProfile')}
            </button>
          </div>

          {/* How this account opens its notes. Replaces the password section: the
              service holds no password, so the only thing worth managing here is
              the set of secrets that can unwrap the vault key. */}
          <UnlockMethods user={user} />
          <AccountPageViewSettings key={user.id} />

          <div className="settings-section">
            <div className="settings-section-title">{workspace.active.name}</div>
            {workspace.active.role !== 'guest' && (
              <button
                className="settings-save-btn"
                onClick={() => {
                  onClose();
                  workspace.openManage();
                }}
              >
                {t('workspace.manage')}
              </button>
            )}
          </div>

          <div className="settings-section">
            <div className="settings-field">
              <label className="settings-label">{t('settings.languageLabel')}</label>
              <select
                className="settings-input"
                value={locale}
                onChange={(e) => setLocale(e.target.value as 'ko' | 'en')}
              >
                <option value="ko">{t('settings.languageKo')}</option>
                <option value="en">{t('settings.languageEn')}</option>
              </select>
            </div>
          </div>
      <div className="sidebar-credit">
        Powered by{' '}
        <a href="https://github.com/aodjo/Quilt" target="_blank" rel="noopener noreferrer">
          Quilt
        </a>{' '}
        v{__APP_VERSION__}
      </div>

        </WorkspaceSettingsSections>
      </div>
    </Modal>
  );
}
