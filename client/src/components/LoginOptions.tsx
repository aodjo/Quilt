import { useRef, useState } from 'react';
import { useI18n } from '../i18n';
import type { LoginMode, LoginOptions, OAuthSettings } from '../lib/api';

export function loginOptions(form: FormData, mode: LoginMode, stored?: OAuthSettings): LoginOptions {
  if (mode === 'local') return { mode, password: String(form.get('password') || '') || undefined };
  if (form.has('restore')) return { mode, google: null };
  const clientId = String(form.get('clientId') || '').trim();
  const clientSecret = String(form.get('clientSecret') || '').trim();
  return { mode, google: clientSecret || clientId !== stored?.clientId ? { clientId, clientSecret } : undefined };
}

export function NewPasswordFields({ admin = false }: { admin?: boolean }) {
  const { t } = useI18n();
  const password = useRef<HTMLInputElement>(null);
  const confirmation = useRef<HTMLInputElement>(null);

  function validateMatch() {
    const field = confirmation.current;
    if (!field) return;
    field.setCustomValidity(field.value && field.value !== password.current?.value
      ? t('authMode.passwordMismatch') : '');
  }

  const passwordLabel = t(admin ? 'authMode.adminPassword' : 'authMode.new');
  const confirmLabel = t(admin ? 'authMode.confirmAdminPassword' : 'authMode.confirmNew');
  const passwordInput = (
    <input ref={password} type="password" name={admin ? 'password' : 'newPassword'}
      required minLength={12} maxLength={256} aria-label={passwordLabel}
      placeholder={t(admin ? 'authMode.length' : 'authMode.newHint')}
      autoComplete="new-password" onInput={validateMatch} />
  );
  const confirmInput = (
    <input ref={confirmation} type="password" name="confirmPassword" required maxLength={256}
      aria-label={confirmLabel} placeholder={admin ? t('authMode.confirmHint') : confirmLabel}
      autoComplete="new-password" onInput={validateMatch} />
  );

  if (!admin) return <>{passwordInput}{confirmInput}</>;
  return <>
    <label className="admin-sso-field">
      <span className="admin-sso-label">{passwordLabel}</span>
      {passwordInput}
    </label>
    <label className="admin-sso-field">
      <span className="admin-sso-label">{confirmLabel}</span>
      {confirmInput}
    </label>
  </>;
}

export function LoginFields({ mode, onChange, stored, current, callbackUrl }: {
  mode: LoginMode;
  onChange: (mode: LoginMode) => void;
  current?: LoginMode;
  stored?: OAuthSettings;
  callbackUrl: string;
}) {
  const { t } = useI18n();
  const [restore, setRestore] = useState(false);
  const [id, setId] = useState(stored?.clientId ?? '');
  const needsSecret = !stored?.clientId || id.trim() !== stored.clientId;
  return <>
    <div className="login-methods" role="radiogroup" aria-label={t('admin.sections.sso')}>
      {(['google', 'local'] as const).map(key => (
        <label key={key}>
          <input type="radio" name="mode" value={key} checked={key === mode}
            onChange={() => onChange(key)} />
          {t('authMode.' + key)}
        </label>
      ))}
    </div>
    {mode === 'local' ? <>
      {current !== 'local' && <NewPasswordFields admin />}
      {current && <p className="admin-note">{t('authMode.localHelp')}</p>}
    </> : <>
      <div className="admin-access-lists">
        <label className="admin-sso-field">
          <span className="admin-sso-label">{t('authMode.clientId')}</span>
          <input name="clientId" value={id} onChange={e => setId(e.target.value)} required
            disabled={restore} placeholder="…apps.googleusercontent.com" autoComplete="off" spellCheck={false} />
        </label>
        <label className="admin-sso-field">
          <span className="admin-sso-label">{t('authMode.clientSecret')}</span>
          <input name="clientSecret" type="password" required={needsSecret} disabled={restore}
            placeholder={t(needsSecret ? 'authMode.enterSecret' : 'authMode.keepSecret')} autoComplete="new-password" />
        </label>
      </div>
      <label className="admin-sso-field">
        <span className="admin-sso-label">{t('authMode.redirect')}</span>
        <input readOnly value={callbackUrl} onFocus={e => e.target.select()} />
      </label>
      {stored?.source === 'unreadable' && <p role="alert">{t('authMode.unreadable')}</p>}
      {stored?.source === 'environment' && <p className="admin-note">{t('authMode.environment')}</p>}
      {stored?.hasEnvironment && stored.source !== 'environment' &&
        <label className="admin-sso-toggle"><input type="checkbox" name="restore" checked={restore}
          onChange={e => setRestore(e.target.checked)} />{t('authMode.restore')}</label>}
    </>}
  </>;
}
