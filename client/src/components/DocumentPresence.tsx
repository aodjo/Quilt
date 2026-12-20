import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LoaderCircle, TriangleAlert, Users } from 'lucide-react';
import type { CollaborationState } from '../lib/editor/collaboration';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';

function Avatar({ name, image }: { name: string; image?: string }) {
  return (
    <span className="document-presence-avatar" aria-hidden="true">
      <span>{Array.from(name.trim())[0]?.toUpperCase() || '?'}</span>
      {image && (
        <img
          src={image}
          alt=""
          referrerPolicy="no-referrer"
          onError={(event) => {
            event.currentTarget.style.display = 'none';
          }}
        />
      )}
    </span>
  );
}

export function DocumentPresence({ state }: { state: CollaborationState | null }) {
  const { t } = useI18n(),
    { user } = useAppContext();
  const [open, setOpen] = useState(false),
    [anchor, setAnchor] = useState({ top: 44, left: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null),
    popupRef = useRef<HTMLDivElement>(null);
  const users = state?.users ?? [];
  const status = state?.error
    ? 'error'
    : !state?.connected
      ? 'offline'
      : !state.synced
        ? 'connecting'
        : state.pending
          ? 'saving'
          : 'saved';
  const label =
    status === 'saved'
      ? t('collaboration.saved')
      : status === 'error'
        ? t('collaboration.error')
        : status === 'offline'
          ? t('collaboration.offline')
          : status === 'saving'
            ? t('collaboration.saving')
            : t('collaboration.connecting');
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      if (
        !popupRef.current?.contains(event.target as Node) &&
        !buttonRef.current?.contains(event.target as Node)
      )
        setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    const close = () => setOpen(false);
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', key);
      window.removeEventListener('resize', close);
    };
  }, [open]);
  return (
    <div className="document-presence" data-state={status} data-count={users.length}>
      {status !== 'saved' && (
        <span className="document-save-state" title={label} aria-hidden="true">
          {status === 'error' || status === 'offline' ? (
            <TriangleAlert />
          ) : (
            <LoaderCircle className="document-saving-spinner" />
          )}
        </span>
      )}
      <span className="document-status-announcement" role="status">
        {label}
      </span>
      {users.length > 0 && (
        <button
          ref={buttonRef}
          className="document-presence-button"
          aria-label={t('collaboration.participantsCount', { count: users.length })}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={users
            .map((person) => (person.id === user?.id ? user.name || user.username : person.name))
            .join(', ')}
          onClick={() => {
            const rect = buttonRef.current!.getBoundingClientRect();
            setAnchor({
              top: rect.bottom + 8,
              left: Math.max(8, Math.min(rect.right - 240, window.innerWidth - 248)),
            });
            setOpen((value) => !value);
          }}
        >
          <Users className="document-presence-compact" aria-hidden="true" />
          <span className="document-presence-avatars">
            {users.slice(0, 3).map((person) => (
              <Avatar
                key={person.id}
                name={person.id === user?.id ? user.name || user.username : person.name}
                image={person.id === user?.id ? user.profileImage : person.profileImage}
              />
            ))}
            {users.length > 3 && (
              <span className="document-presence-overflow">+{users.length - 3}</span>
            )}
          </span>
        </button>
      )}
      {open &&
        createPortal(
          <section
            ref={popupRef}
            className="document-participants"
            role="dialog"
            aria-label={t('collaboration.participants')}
            style={anchor}
          >
            <h2>{t('collaboration.participantsCount', { count: users.length })}</h2>
            <ul>
              {users.map((person) => (
                <li key={person.id}>
                  <Avatar
                    name={person.name}
                    image={person.id === user?.id ? user.profileImage : person.profileImage}
                  />
                  <span>
                    {person.id === user?.id ? user.name || user.username : person.name}
                    {person.id === user?.id && <small>{t('collaboration.you')}</small>}
                  </span>
                  <span className="document-participant-online" title={t('collaboration.online')} />
                </li>
              ))}
            </ul>
          </section>,
          document.body,
        )}
    </div>
  );
}
