import { LoginFields, loginOptions } from './LoginOptions';
import { useEffect, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import * as api from '../lib/api';
import type { LoginBranding, BrowserAccount } from '../lib/api';
import { useI18n } from '../i18n';
import { AsciiGlobe } from './AsciiGlobe';
import { parseDatabaseUniqueId } from '../../../worker/src/lib/database-unique-id';
import { isDatabaseFormResponsePath } from '../lib/databaseFormPath';

const DEFAULT_LOGIN_BRANDING: LoginBranding = {
  logo: '',
  title: 'Quilt',
  description: '',
};

/** Why a sign-in attempt was turned away, keyed to the server's redirect code. */
const SSO_ERRORS: Record<string, string> = {
  disabled: 'login.ssoErrorDisabled',
  no_verified_email: 'login.ssoErrorNoVerifiedEmail',
  domain_not_allowed: 'login.ssoErrorDomain',
  not_provisioned: 'login.ssoErrorNotProvisioned',
  blocked: 'login.ssoErrorBlocked',
  failed: 'login.ssoErrorFailed',
};

function isLogoImage(value: string): boolean {
  return /^\/uploads\/|^https?:\/\//i.test(value.trim());
}

/**
 * Whether sign-in can be offered.
 *
 * Three states, not a boolean: "the server says Google is off" and "the server
 * did not answer" lead the visitor to different places — one is nothing they
 * can act on, the other is worth retrying — and collapsing them would tell
 * someone their workspace is unconfigured when the network simply dropped.
 */
type SsoState = 'checking' | 'ready' | 'off' | 'unreachable' | 'local' | 'setup';

export function LoginPage() {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const [branding, setBranding] = useState<LoginBranding>(DEFAULT_LOGIN_BRANDING);
  const [sso, setSso] = useState<SsoState>('checking');
  const [mode, setMode] = useState<api.LoginMode>('local');
  const [setup, setSetup] = useState<Awaited<ReturnType<typeof api.fetchSsoStatus>>>();
  const [changing, setChanging] = useState(false);
  const [required, setRequired] = useState(false);
  const passwordLabel = t(changing ? 'authMode.currentPassword' : 'authMode.password');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [accounts, setAccounts] = useState<BrowserAccount[]>([]);
  const logoIsImage = isLogoImage(branding.logo);
  const redirect = new URLSearchParams(window.location.search).get('redirect') ?? '';
  const destination = (redirect.startsWith('/') && parseDatabaseUniqueId(redirect.slice(1))) ||
    isDatabaseFormResponsePath(redirect) ? redirect : '/';
  const googleSignIn = destination === '/' ? api.GOOGLE_SIGN_IN_URL
    : `${api.GOOGLE_SIGN_IN_URL}?${new URLSearchParams({ redirect: destination })}`;

  // The callback redirects back here with ?sso_error=<code> when it turns an
  // account away. Read once and cleared from the URL, so a refresh does not
  // re-show a message about an attempt the user has already moved on from.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('sso_error');
    if (!code) return;
    setError(t(SSO_ERRORS[code] ?? 'login.ssoErrorFailed'));
    params.delete('sso_error');
    const query = params.toString();
    window.history.replaceState({}, '', query ? `/login?${query}` : '/login');
  }, [t]);

  useEffect(() => {
    let active = true;
    api
      .fetchLoginBranding()
      .then((res) => {
        if (!active) return;
        if (res?.branding) setBranding(res.branding);
      })
      .catch(() => {});
    void api
      .fetchBrowserAccounts()
      .then((data) => {
        if (active) setAccounts(data.accounts);
      })
      .catch(() => {});
    // 'off' only when the server actually said so, so the button is never shown
    // pointing at a flow that cannot complete — and never hidden behind a claim
    // the server never made.
    api
      .fetchSsoStatus()
      .then((res) => {
        if (!active) return;
        if (res.setup) setSetup(res);
        setSso(res.setup ? 'setup' : res.local ? 'local' : res.google ? 'ready' : 'off');
      })
      .catch(() => {
        if (active) setSso('unreachable');
      });
    return () => {
      active = false;
    };
  }, []);

  const initialGoogle: api.OAuthSettings | undefined = setup?.setupClientId ? {
    source: 'environment', hasEnvironment: true, clientId: setup.setupClientId, callbackUrl: setup.callbackUrl ?? '',
  } : undefined;

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    try {
      if (sso === 'setup') {
        const email = setup?.adminEmailConfigured ? undefined : String(form.get('email') ?? '').trim();
        await api.setupLogin(email, loginOptions(form, mode, initialGoogle));
        window.location.replace('/login');
        return;
      }
      const result = await api.localLogin(String(form.get('email')), String(form.get('password')),
        changing ? String(form.get('newPassword')) : undefined);
      if (result.changeRequired) {
        setChanging(true);
        setRequired(true);
        return;
      }
      window.location.assign(destination);
    } catch (e) {
      // Another tab may have completed onboarding while this form was open.
      if (sso === 'setup' && e instanceof api.ApiError && [403, 409].includes(e.status)) {
        window.location.replace('/login');
        return;
      }
      setError(e instanceof Error ? e.message : t('login.ssoErrorFailed'));
    } finally {
      setBusy(false);
    }
  }

  if (sso === 'checking') return <div className="app-loading"><div className="app-loading-spinner" /></div>;
  if (sso === 'setup' && pathname !== '/admin/setup') return <Navigate to="/admin/setup" replace />;
  if (sso !== 'setup' && pathname === '/admin/setup') return <Navigate to="/login" replace />;

  if (sso === 'setup') return (
    <main className="login-setup">
      <h1>{t('authMode.setup')}</h1>
      <form className="admin-inline-form admin-sso-form" onSubmit={submit}>
        {!setup?.adminEmailConfigured && (
          <label className="admin-sso-field">
            <span className="admin-sso-label">{t('authMode.adminEmail')}</span>
            <input name="email" type="email" autoComplete="username" required maxLength={254}
              spellCheck={false} autoCapitalize="none" placeholder="admin@example.com" />
          </label>
        )}
        <LoginFields mode={mode} onChange={setMode} callbackUrl={setup?.callbackUrl ?? ''} stored={initialGoogle} />
        {error && <div className="login-error" role="alert">{error}</div>}
        <button type="submit" disabled={busy}>{t('admin.actions.save')}</button>
      </form>
    </main>
  );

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

          {error && (
            <div className="login-error" role="alert">
              {error}
            </div>
          )}
          {accounts.length > 0 && (
            <div className="workspace-login-accounts" aria-label={t('workspace.signedInAccounts')}>
              {accounts.map((account) => (
                <button
                  key={account.user.id}
                  onClick={() => {
                    void api
                      .switchBrowserAccount(account.user.id)
                      .then(() => {
                        window.location.href = destination;
                      })
                      .catch((e) => setError(e.message));
                  }}
                >
                  <span>
                    <strong>{account.user.name || account.user.username}</strong>
                    <small>{account.user.email}</small>
                  </span>
                </button>
              ))}
            </div>
          )}

          {sso === 'local' && (
            <form className="admin-inline-form local-login" onSubmit={submit}>
              <input name="email" type="email" autoComplete="username" required
                aria-label={t('admin.placeholder.email')} placeholder={t('admin.placeholder.email')} />
              <input name="password" type="password" autoComplete="current-password" required maxLength={256}
                aria-label={passwordLabel} placeholder={passwordLabel} />
              {required && <p className="admin-note">{t('authMode.firstLogin')}</p>}
              {changing && <input name="newPassword" type="password" autoComplete="new-password" required
                minLength={12} maxLength={256} aria-label={t('authMode.new')} placeholder={t('authMode.newHint')} />}
              <button type="submit" disabled={busy}>{t(changing ? 'authMode.changeLogin' : 'authMode.signIn')}</button>
              {!required && <button type="button" onClick={() => setChanging(!changing)}>
                {t(changing ? 'authMode.cancel' : 'authMode.change')}
              </button>}
            </form>
          )}
          {sso === 'ready' && (
            <section className="login-sso">
              <p className="login-sso-question">{t('login.ssoQuestion')}</p>
              {/* A real navigation, not a fetch: the OAuth handshake redirects
                  out to Google and back, which XHR cannot follow. */}
              <a className="login-btn google" href={googleSignIn}>
                <GoogleMark />
                {t('login.ssoContinueGoogle')}
              </a>
              <p className="login-sso-hint">
                Powered by{' '}
                <a href="https://github.com/aodjo/quilt" target="_blank" rel="noopener noreferrer">
                  Quilt
                </a>{' '}
                v{__APP_VERSION__}
              </p>
            </section>
          )}

          {/* Nothing the visitor caused and nothing they can fix: says what is
              true and stops, rather than offering a button that would
              dead-end. */}
          {sso === 'off' && <p className="login-unavailable">{t('login.ssoUnavailable')}</p>}

          {sso === 'unreachable' && (
            <section className="login-sso">
              <p className="login-unavailable">{t('login.ssoUnreachable')}</p>
              <button className="login-btn primary" onClick={() => window.location.reload()}>
                {t('login.retry')}
              </button>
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
      <path
        fill="#4285F4"
        d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.81.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z"
      />
      <path
        fill="#FBBC05"
        d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33z"
      />
      <path
        fill="#EA4335"
        d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z"
      />
    </svg>
  );
}
