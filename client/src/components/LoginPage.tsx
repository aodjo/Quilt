import { useEffect, useState } from 'react';
import * as api from '../lib/api';
import type { LoginBranding } from '../lib/api';
import { useI18n } from '../i18n';

const DEFAULT_LOGIN_BRANDING: LoginBranding = {
  logo: '',
  title: 'Quilt',
  description: '',
};

function isLogoImage(value: string): boolean {
  return /^\/uploads\/|^https?:\/\//i.test(value.trim());
}

export function LoginPage() {
  const { t } = useI18n();
  // Login state
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  // Password change state (after login with mustChangePassword)
  const [needsChange, setNeedsChange] = useState(false);
  const [loginPassword, setLoginPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [branding, setBranding] = useState<LoginBranding>(DEFAULT_LOGIN_BRANDING);
  const logoIsImage = isLogoImage(branding.logo);

  useEffect(() => {
    let active = true;
    api.fetchLoginBranding()
      .then((res) => {
        if (!active) return;
        if (res?.branding) {
          setBranding(res.branding);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const result = await api.login(username, password);
      if (result.mustChangePassword) {
        setLoginPassword(password);
        setNeedsChange(true);
        setPassword('');
      } else {
        window.location.href = '/';
      }
    } catch (err: any) {
      setError(err.message || t('login.errorGeneric'));
    } finally {
      setLoading(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (newPassword.length < 4) {
      setError(t('login.passwordTooShort'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(t('login.passwordMismatch'));
      return;
    }

    setLoading(true);
    try {
      await api.changePassword(loginPassword, newPassword);
      window.location.href = '/';
    } catch (err: any) {
      setError(err.message || t('login.errorGeneric'));
    } finally {
      setLoading(false);
    }
  };

  if (needsChange) {
    return (
      <div className="login-page">
        <div className="login-card">
          <div className="login-branding-head">
            <div className={`login-logo${logoIsImage ? ' has-image' : ''}`}>
              {logoIsImage ? (
                <img src={branding.logo} alt={t('login.logoAlt')} />
              ) : (
                'Q'
              )}
            </div>
            <h1 className="login-title">{t('login.changeTitle')}</h1>
          </div>
          <p className="login-desc">{t('login.changeDesc')}</p>

          <form onSubmit={handleChangePassword} className="login-form">
            <input
              type="password"
              className="login-input"
              placeholder={t('login.newPassword')}
              value={newPassword}
              onChange={e => setNewPassword(e.target.value)}
              required
              minLength={4}
              autoFocus
            />
            <input
              type="password"
              className="login-input"
              placeholder={t('login.newPasswordConfirm')}
              value={confirmPassword}
              onChange={e => setConfirmPassword(e.target.value)}
              required
              minLength={4}
            />
            {error && <div className="login-error">{error}</div>}
            <button type="submit" className="login-btn primary" disabled={loading}>
              {loading ? t('login.processing') : t('login.changePassword')}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="login-page">
      <div className="login-card">
        <div className="login-branding-head">
          <div className={`login-logo${logoIsImage ? ' has-image' : ''}`}>
            {logoIsImage ? (
              <img src={branding.logo} alt={t('login.logoAlt')} />
            ) : (
              'Q'
            )}
          </div>
          <h1 className="login-title">{branding.title}</h1>
        </div>
        <p className="login-desc">{branding.description || t('login.platformDesc')}</p>

        <form onSubmit={handleLogin} className="login-form">
          <input
            type="text"
            className="login-input"
            placeholder={t('login.usernamePlaceholder')}
            value={username}
            onChange={e => setUsername(e.target.value)}
            required
          />
          <input
            type="password"
            className="login-input"
            placeholder={t('login.passwordPlaceholder')}
            value={password}
            onChange={e => setPassword(e.target.value)}
            required
            minLength={4}
          />
          {error && <div className="login-error">{error}</div>}
          <button type="submit" className="login-btn primary" disabled={loading}>
            {loading ? t('login.processing') : t('login.login')}
          </button>
        </form>
      </div>
    </div>
  );
}
