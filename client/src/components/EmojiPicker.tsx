import { useState } from 'react';

const EMOJI_GROUPS: Record<string, string[]> = {
  '자주 사용': ['📄', '📝', '📋', '📌', '⭐', '💡', '🎯', '🔥', '✅', '❌', '⚡', '💬', '📊', '📈', '🔧', '🛠️', '🎨', '🎮', '🏗️', '📦'],
  '표정': ['😀', '😊', '😎', '🤔', '😂', '🥳', '😴', '🤯', '😱', '🥰', '👍', '👎', '👏', '🙌', '💪', '🤝'],
  '동물/자연': ['🐶', '🐱', '🐻', '🦊', '🐸', '🌟', '🌈', '🌙', '🌞', '🍀', '🌺', '🌻', '🌲', '🍎', '🍕', '☕'],
  '사물': ['💻', '📱', '🖥️', '⌨️', '🖱️', '📸', '🎵', '🎬', '📚', '🔑', '🏠', '🚀', '✈️', '🚗', '⚔️', '🛡️'],
  '기호': ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '♻️', '⚠️', '🔔', '💎', '🏆', '🎖️', '🏅'],
};

interface Props {
  onSelect: (emoji: string) => void;
  onRemove?: () => void;
  onClose: () => void;
}

export function EmojiPicker({ onSelect, onRemove, onClose }: Props) {
  const [search, setSearch] = useState('');

  const allEmojis = Object.values(EMOJI_GROUPS).flat();
  const filtered = search ? allEmojis.filter(() => true) : null; // Simple passthrough; real search would need emoji names

  return (
    <div className="emoji-picker" onClick={e => e.stopPropagation()}>
      <input
        className="emoji-picker-search"
        placeholder="이모지 검색..."
        value={search}
        onChange={e => setSearch(e.target.value)}
        autoFocus
      />
      {onRemove && (
        <button className="emoji-picker-remove" onClick={() => { onRemove(); onClose(); }}>
          아이콘 제거
        </button>
      )}
      <div className="emoji-picker-grid">
        {filtered
          ? filtered.map(e => (
              <button key={e} className="emoji-btn" onClick={() => { onSelect(e); onClose(); }}>{e}</button>
            ))
          : Object.entries(EMOJI_GROUPS).map(([group, emojis]) => (
              <div key={group}>
                <div className="emoji-group-title">{group}</div>
                <div className="emoji-group-items">
                  {emojis.map(e => (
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
