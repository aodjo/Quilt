import { useState } from 'react';
import { useI18n } from '../i18n';

const EMOJI_GROUPS = [
  {
    labelKey: 'emoji.group.frequent',
    emojis: ['📄', '📝', '📋', '📌', '⭐', '💡', '🎯', '🔥', '✅', '❌', '⚡', '💬', '📊', '📈', '🔧', '🛠️', '🎨', '🎮', '🏗️', '📦'],
  },
  {
    labelKey: 'emoji.group.faces',
    emojis: ['😀', '😊', '😎', '🤔', '😂', '🥳', '😴', '🤯', '😱', '🥰', '👍', '👎', '👏', '🙌', '💪', '🤝'],
  },
  {
    labelKey: 'emoji.group.animalsNature',
    emojis: ['🐶', '🐱', '🐻', '🦊', '🐸', '🌟', '🌈', '🌙', '🌞', '🍀', '🌺', '🌻', '🌲', '🍎', '🍕', '☕'],
  },
  {
    labelKey: 'emoji.group.objects',
    emojis: ['💻', '📱', '🖥️', '⌨️', '🖱️', '📸', '🎵', '🎬', '📚', '🔑', '🏠', '🚀', '✈️', '🚗', '⚔️', '🛡️'],
  },
  {
    labelKey: 'emoji.group.symbols',
    emojis: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '♻️', '⚠️', '🔔', '💎', '🏆', '🎖️', '🏅'],
  },
] as const;

interface Props {
  onSelect: (emoji: string) => void;
  onRemove?: () => void;
  onClose: () => void;
}

export function EmojiPicker({ onSelect, onRemove, onClose }: Props) {
  const { t } = useI18n();
  const [search, setSearch] = useState('');

  const allEmojis = EMOJI_GROUPS.flatMap(group => group.emojis);
  const filtered = search ? allEmojis.filter(() => true) : null; // Simple passthrough; real search would need emoji names

  return (
    <div className="emoji-picker" onClick={e => e.stopPropagation()}>
      <input
        className="emoji-picker-search"
        placeholder={t('emoji.searchPlaceholder')}
        value={search}
        onChange={e => setSearch(e.target.value)}
        autoFocus
      />
      {onRemove && (
        <button className="emoji-picker-remove" onClick={() => { onRemove(); onClose(); }}>
          {t('emoji.removeIcon')}
        </button>
      )}
      <div className="emoji-picker-grid">
        {filtered
          ? filtered.map(e => (
              <button key={e} className="emoji-btn" onClick={() => { onSelect(e); onClose(); }}>{e}</button>
            ))
          : EMOJI_GROUPS.map(group => (
              <div key={group.labelKey}>
                <div className="emoji-group-title">{t(group.labelKey)}</div>
                <div className="emoji-group-items">
                  {group.emojis.map(e => (
                    <button key={e} className="emoji-btn" onClick={() => { onSelect(e); onClose(); }}>{e}</button>
                  ))}
                </div>
              </div>
            ))
        }
      </div>
    </div>
  );
}
