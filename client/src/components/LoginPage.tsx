import { useEffect, useState } from 'react';
import * as api from '../lib/api';
import type { LoginBranding } from '../lib/api';
import { useI18n } from '../i18n';
import { AsciiGlobe } from './AsciiGlobe';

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
  const [googleEnabled, setGoogleEnabled] = useState(false);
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
    // Stays false when the server has no Google credentials, so the button is
    // never shown pointing at a flow that cannot complete.
    api.fetchSsoStatus()
      .then((res) => {
        if (active) setGoogleEnabled(!!res?.google);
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
    } catch (err) {
      setError(err instanceof Error ? err.message : t('login.errorGeneric'));
    } finally {
      setLoading(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (newPassword.length < api.MIN_PASSWORD_LENGTH) {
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
    } catch (err) {
      setError(err instanceof Error ? err.message : t('login.errorGeneric'));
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
              minLength={api.MIN_PASSWORD_LENGTH}
              autoFocus
            />
            <input
              type="password"
              className="login-input"
              placeholder={t('login.newPasswordConfirm')}
              value={confirmPassword}
              onChange={e => setConfirmPassword(e.target.value)}
              required
              minLength={api.MIN_PASSWORD_LENGTH}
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
      <main className="login-shell">
        {/* The globe is the page's thesis, not decoration beside a form: it is
            the one thing on screen that is computed rather than drawn, which is
            what this product is. */}
        <div className="login-stage" aria-hidden="true">
          <AsciiGlobe rows={30} />
        </div>

        <div className="login-panel">
          <header className="login-head">
            {logoIsImage && (
              <img className="login-mark" src={branding.logo} alt={t('login.logoAlt')} />
            )}
            <h1 className="login-title">{branding.title}</h1>
            <p className="login-desc">{branding.description || t('login.platformDesc')}</p>
          </header>

          <form onSubmit={handleLogin} className="login-form">
            <input
              type="text"
              className="login-input"
              placeholder={t('login.usernamePlaceholder')}
              value={username}
              onChange={e => setUsername(e.target.value)}
              autoComplete="username"
              required
            />
            <input
              type="password"
              className="login-input"
              placeholder={t('login.passwordPlaceholder')}
              value={password}
              onChange={e => setPassword(e.target.value)}
              autoComplete="current-password"
              required
              minLength={api.MIN_PASSWORD_LENGTH}
            />
            {error && <div className="login-error" role="alert">{error}</div>}
            <button type="submit" className="login-btn primary" disabled={loading}>
              {loading ? t('login.processing') : t('login.login')}
            </button>
          </form>

          {googleEnabled && (
            <section className="login-sso">
              <div className="login-divider"><span>{t('login.ssoDivider')}</span></div>
              {/* A real navigation, not a fetch: the OAuth handshake redirects
                  out to Google and back, which XHR cannot follow. */}
              <a className="login-btn google" href={api.GOOGLE_SIGN_IN_URL}>
                <GoogleMark />
                {t('login.ssoContinueGoogle')}
              </a>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}

/** Google's brand mark, inlined so the button needs no network request. */
function GoogleMark() {
  return (
    <svg className="login-google-mark" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
      <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z" />
      <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.81.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z" />
      <path fill="#FBBC05" d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33z" />
      <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z" />
    </svg>
  );
}
