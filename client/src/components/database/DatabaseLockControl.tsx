import { useId, useRef } from 'react';
import { LockKeyhole, LockKeyholeOpen } from 'lucide-react';
import { useI18n } from '../../i18n';

interface Props {
  locked: boolean;
  unlockedForMe: boolean;
  canEdit: boolean;
  onChange: (scope: 'everyone' | 'personal', locked: boolean) => void;
}

export function DatabaseLockControl({ locked, unlockedForMe, canEdit, onChange }: Props) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  if (!locked) {
    return canEdit ? (
      <button
        type="button"
        className="qdb-lock-trigger qdb-tool-icon"
        aria-label={t('dbx.lockDatabase')}
        title={t('dbx.lockDatabase')}
        onClick={() => onChange('everyone', true)}
      >
        <LockKeyholeOpen size={15} aria-hidden="true" />
      </button>
    ) : null;
  }

  if (!canEdit) {
    return (
      <span className="qdb-lock-status">
        <LockKeyhole size={14} aria-hidden="true" />
        {t('dbx.databaseLocked')}
      </span>
    );
  }

  const label = t(unlockedForMe ? 'dbx.relockDatabase' : 'dbx.databaseLocked');
  const change = (scope: 'everyone' | 'personal', nextLocked: boolean) => {
    menu.current?.hidePopover();
    onChange(scope, nextLocked);
  };
  return (
    <>
      <button
        type="button"
        className="qdb-lock-trigger qdb-tool-icon"
        ref={trigger}
        popoverTarget={id}
        aria-label={label}
        title={label}
      >
        {unlockedForMe ? (
          <LockKeyholeOpen size={14} aria-hidden="true" />
        ) : (
          <LockKeyhole size={14} aria-hidden="true" />
        )}
      </button>
      <div
        className="qdb-lock-menu"
        id={id}
        popover="auto"
        ref={menu}
        onBeforeToggle={(event) => {
          if (event.newState !== 'open' || !trigger.current) return;
          const anchor = trigger.current.getBoundingClientRect();
          const position = event.currentTarget.style;
          position.top = `${Math.min(anchor.bottom + 6, innerHeight - 104)}px`;
          position.left = `${Math.max(8, Math.min(anchor.left, innerWidth - 218))}px`;
        }}
      >
        <button type="button" onClick={() => change('personal', unlockedForMe)}>
          {t(unlockedForMe ? 'dbx.relockDatabase' : 'dbx.unlockForMe')}
        </button>
        <button type="button" onClick={() => change('everyone', false)}>
          {t('dbx.unlockForEveryone')}
        </button>
      </div>
    </>
  );
}
