import { useCallback, useEffect, useState } from 'react';
import * as api from '../lib/api';
import type { VaultWrapper, WrapperMethod } from '../lib/api';
import * as vault from '../lib/vault';
import { useI18n } from '../i18n';

/**
 * Manages the ways an account can unlock its notes.
 *
 * The list is the honest picture of who can open this vault, so it says which
 * method each row is rather than only a friendly name — "Mac" and "Google
 * Drive" have very different consequences if the device or the account is lost,
 * and a user deciding what to remove needs to see that difference.
 *
 * Adding a method requires the vault to be open, because sealing the vault key
 * under a new secret means holding the vault key. There is no server-side path
 * to add one, and that is not an oversight to be worked around later.
 */

/** Human labels and the one-line consequence of each method. */
const METHOD_COPY: Record<WrapperMethod, { name: string; note: string }> = {
  passkey: { name: 'settings.methodPasskey', note: 'settings.methodPasskeyNote' },
  drive: { name: 'settings.methodDrive', note: 'settings.methodDriveNote' },
  'recovery-key': { name: 'settings.methodRecovery', note: 'settings.methodRecoveryNote' },
};

interface Props {
  /** The signed-in user, needed to name a passkey to the authenticator. */
  user: { id: string; username: string; name: string };
}

export function UnlockMethods({ user }: Props) {
  const { t, locale } = useI18n();
  const [wrappers, setWrappers] = useState<VaultWrapper[] | null>(null);
  const [clientId, setClientId] = useState('');
  const [unlocked, setUnlocked] = useState(() => vault.current() !== null);
  const [busy, setBusy] = useState<WrapperMethod | 'unlock' | null>(null);
  const [error, setError] = useState('');
  // Held only long enough to show. Closing the panel loses it, which is the
  // whole nature of a recovery key and is said plainly in the copy.
  const [freshRecoveryKey, setFreshRecoveryKey] = useState('');
  // What the user typed to unlock with a recovery key. Cleared on success.
  const [typedRecoveryKey, setTypedRecoveryKey] = useState('');

  const refresh = useCallback(() => {
    api
      .fetchVaultWrappers()
      .then((res) => setWrappers(res.wrappers))
      .catch(() => setWrappers([]));
  }, []);

  useEffect(() => {
    refresh();
    api
      .fetchSsoStatus()
      .then((res) => setClientId(res.clientId || ''))
      .catch(() => {});
    return vault.subscribe((v) => setUnlocked(v !== null));
  }, [refresh]);

  const handleAdd = async (method: WrapperMethod) => {
    setError('');
    setBusy(method);
    try {
      await vault.addMethod(method, {
        clientId,
        userId: user.id,
        userName: user.name || user.username,
        onRecoveryKey: setFreshRecoveryKey,
      });
      refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('settings.methodAddFailed'));
    } finally {
      setBusy(null);
    }
  };

  const handleRemove = async (wrapper: VaultWrapper) => {
    setError('');
    try {
      await vault.removeMethod(wrapper.id);
      refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('settings.methodRemoveFailed'));
    }
  };

  /**
   * Opens the vault with one registered method.
   *
   * Driven by an explicit click rather than tryAutoUnlock, which deliberately
   * skips Drive because its consent popup needs a user gesture. A click is that
   * gesture — routing this through the automatic path instead would leave
   * anyone whose only method is Drive unable to unlock here at all.
   */
  const handleUnlock = async (wrapper: VaultWrapper) => {
    setError('');
    setBusy('unlock');
    try {
      await vault.unlock(wrapper, { clientId, recoveryKey: typedRecoveryKey });
      setTypedRecoveryKey('');
      refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('settings.unlockFailed'));
    } finally {
      setBusy(null);
    }
  };

  const formatDate = (ms: number) =>
    new Date(ms).toLocaleDateString(locale === 'ko' ? 'ko-KR' : 'en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });

  const existing = new Set((wrappers ?? []).map((w) => w.method));
  const addable = vault
    .availableMethods(clientId)
    // A passkey per device is expected; the other two are one apiece, and the
    // server rejects a second anyway.
    .filter((m) => m === 'passkey' || !existing.has(m));

  return (
    <div className="settings-section">
      <div className="settings-section-title">{t('settings.unlockSection')}</div>
      <p className="settings-section-note">{t('settings.unlockSectionNote')}</p>

      {wrappers === null ? (
        <p className="settings-hint">{t('common.loading')}</p>
      ) : wrappers.length === 0 ? (
        <p className="settings-hint">{t('settings.unlockNone')}</p>
      ) : (
        <ul className="unlock-list">
          {wrappers.map((w) => {
            const method = t(METHOD_COPY[w.method].name);
            const label = w.label || method;
            // A Drive wrapper's label IS its method, so naming it twice would
            // read as a rendering bug. A passkey's label is a device, which the
            // method genuinely qualifies.
            const meta = [
              label === method ? '' : method,
              `${t('settings.unlockAdded')} ${formatDate(w.createdAt)}`,
              w.lastUsedAt ? `${t('settings.unlockLastUsed')} ${formatDate(w.lastUsedAt)}` : '',
            ].filter(Boolean);

            return (
              <li key={w.id} className="unlock-item">
                <div className="unlock-item-text">
                  <span className="unlock-item-label">{label}</span>
                  <span className="unlock-item-meta">{meta.join(' · ')}</span>
                </div>
                <button
                  className="unlock-remove"
                  onClick={() => handleRemove(w)}
                  // Disabling the only row would leave no way to explain why. The
                  // server refuses it and the message says which rule applied.
                  aria-label={t('settings.unlockRemove')}
                >
                  {t('settings.unlockRemove')}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {error && (
        <div className="settings-message error" role="alert">
          {error}
        </div>
      )}

      {freshRecoveryKey && (
        <div className="unlock-recovery" role="alert">
          <p className="unlock-recovery-title">{t('settings.recoveryShownOnce')}</p>
          <code className="unlock-recovery-key">{freshRecoveryKey}</code>
          <button className="settings-save-btn" onClick={() => setFreshRecoveryKey('')}>
            {t('settings.recoveryWrittenDown')}
          </button>
        </div>
      )}

      {unlocked ? (
        <div className="unlock-actions">
          {addable.map((method) => (
            <button
              key={method}
              className="settings-save-btn"
              onClick={() => handleAdd(method)}
              disabled={busy !== null}
            >
              {busy === method ? t('settings.methodAdding') : t(METHOD_COPY[method].name)}
            </button>
          ))}
        </div>
      ) : (
        <div className="unlock-actions">
          <p className="settings-hint">{t('settings.unlockToManage')}</p>
          {/* One button per registered method, not a single "unlock". The
              methods are not interchangeable — one asks the authenticator, one
              opens a Google popup, one needs something typed — so the choice
              belongs to the user rather than to a heuristic. */}
          {/* Above the buttons, because the recovery-key button is disabled
              until this is filled in — a field below it would explain the
              disabled state only after the user had already puzzled over it. */}
          {(wrappers ?? []).some((w) => w.method === 'recovery-key') && (
            <input
              className="settings-input unlock-recovery-input"
              value={typedRecoveryKey}
              onChange={(e) => setTypedRecoveryKey(e.target.value)}
              placeholder={t('settings.recoveryPlaceholder')}
              autoComplete="off"
              spellCheck={false}
            />
          )}
          {(wrappers ?? []).map((w) => {
            const needsTyping = w.method === 'recovery-key';
            return (
              <button
                key={w.id}
                className="settings-save-btn"
                onClick={() => handleUnlock(w)}
                disabled={busy !== null || (needsTyping && !typedRecoveryKey.trim())}
              >
                {busy === 'unlock'
                  ? t('settings.unlocking')
                  : `${t('settings.unlockWith')} ${w.label || t(METHOD_COPY[w.method].name)}`}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
