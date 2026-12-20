import { useId, useRef, useState } from 'react';
import { SmilePlus } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { DatabaseFeedReaction } from '../../lib/api';
import { EmojiPicker } from '../EmojiPicker';

export function DatabaseFeedReactions({ reactions, canReact, onChange }: {
  reactions: DatabaseFeedReaction[];
  canReact: boolean;
  onChange: (emoji: string, active: boolean) => Promise<void>;
}) {
  const { t } = useI18n();
  const pickerId = useId();
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const changing = useRef(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  if (!reactions.length && !canReact) return null;

  async function change(emoji: string) {
    if (changing.current || !canReact) return;
    changing.current = true;
    setSaving(true);
    setError('');
    try {
      await onChange(emoji, !reactions.some((entry) => entry.emoji === emoji && entry.reacted));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('comments.actionFailed'));
    } finally {
      changing.current = false;
      setSaving(false);
    }
  }

  return <div className="qdb-feed-reactions" aria-label={t('dbx.feed.reactions')} role="group">
    {reactions.map(({ emoji, count, reacted }) => (
      canReact ? <button key={emoji} type="button" className="qdb-feed-reaction" aria-pressed={reacted}
        aria-disabled={saving || undefined} onClick={() => void change(emoji)}>
        <span>{emoji}</span> <span>{count}</span>
      </button> : <span key={emoji} className="qdb-feed-reaction"><span>{emoji}</span> <span>{count}</span></span>
    ))}
    {canReact && <button ref={trigger} type="button" className="qdb-feed-react-button"
      popoverTarget={pickerId} aria-label={t('dbx.feed.addReaction')} aria-haspopup="dialog" disabled={saving}>
      <SmilePlus size={17} aria-hidden="true" />
    </button>}
    {canReact && <div ref={picker} id={pickerId} className="qdb-feed-emoji-popover" popover="auto" role="dialog"
      aria-label={t('dbx.feed.addReaction')} onToggle={(event) => {
        const popover = event.currentTarget, open = popover.matches(':popover-open');
        setPickerOpen(open);
        const source = trigger.current?.getBoundingClientRect();
        if (!open || !source) return;
        popover.style.setProperty('--qdb-feed-picker-x', `${source.left}px`);
        popover.style.setProperty('--qdb-feed-picker-top', `${source.top}px`);
        popover.style.setProperty('--qdb-feed-picker-bottom', `${source.bottom}px`);
        popover.dataset.side = innerHeight - source.bottom < 300 && source.top > innerHeight - source.bottom
          ? 'above' : 'below';
      }}>
      {pickerOpen && <EmojiPicker onSelect={(emoji) => void change(emoji)}
        onClose={() => picker.current?.hidePopover()} />}
    </div>}
    {error && <p className="thread-action-error" role="alert">{error}</p>}
  </div>;
}
