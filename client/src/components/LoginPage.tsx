import { useState } from 'react';
import * as api from '../lib/api';
import { useI18n } from '../i18n';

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
          <div className="login-logo">Q</div>
          <h1 className="login-title">{t('login.changeTitle')}</h1>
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
        <div className="login-logo">Q</div>
        <h1 className="login-title">Quilt</h1>
        <p className="login-desc">{t('login.platformDesc')}</p>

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
