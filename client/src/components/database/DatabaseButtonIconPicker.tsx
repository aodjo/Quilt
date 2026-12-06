import { useState, type ReactNode } from 'react';
import { SmilePlus } from 'lucide-react';
import { useI18n } from '../../i18n';
import { EmojiPicker } from '../EmojiPicker';
import { PageIconMark, pageGlyphColors, pageGlyphs } from '../PageIconMark';

export function DatabaseButtonIconPicker({ icon, onChange, label, imageUrl, imagePicker }: {
  icon: string;
  onChange: (icon: string) => void;
  label?: string;
  imageUrl?: string;
  imagePicker?: (select: (icon: string) => void) => ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<'glyph' | 'emoji' | 'image'>(imageUrl ? 'image' : 'glyph');
  const [color, setColor] = useState('default');
  const [query, setQuery] = useState('');
  const select = (value: string) => {
    onChange(value);
    setOpen(false);
  };

  return <div className="qdb-button-icon">
    <button type="button" className="qdb-property-text-button" aria-expanded={open}
      aria-label={label ?? t(icon ? 'dbx.button.icon.change' : 'dbx.button.icon.add')}
      onClick={() => setOpen(!open)}>
      {imageUrl ? <img className="qdb-icon-picker-image" src={imageUrl} alt="" referrerPolicy="no-referrer" />
        : icon ? <PageIconMark icon={icon} /> : <SmilePlus size={16} aria-hidden="true" />}
      {label ?? t(icon ? 'dbx.button.icon.change' : 'dbx.button.icon.add')}
    </button>
    {open && <div className="qdb-button-icon-picker">
      <div className="qdb-button-icon-types">
        <button type="button" className="qdb-property-text-button" aria-pressed={type === 'glyph'}
          onClick={() => setType('glyph')}>{t('dbx.button.icon.glyphs')}</button>
        <button type="button" className="qdb-property-text-button" aria-pressed={type === 'emoji'}
          onClick={() => setType('emoji')}>{t('dbx.button.icon.emoji')}</button>
        {imagePicker && <button type="button" className="qdb-property-text-button" aria-pressed={type === 'image'}
          onClick={() => setType('image')}>{t('coverPicker.tab.image')}</button>}
        {icon && <button type="button" className="qdb-property-text-button"
          onClick={() => select('')}>{t('dbx.button.icon.clearSelection')}</button>}
      </div>
      {type === 'image' ? imagePicker?.(select) : type === 'emoji' ? <EmojiPicker onSelect={select} onClose={() => setOpen(false)} /> : <>
        <div className="qdb-button-icon-search">
          <input value={query} placeholder={t('dbx.button.icon.search')} aria-label={t('dbx.button.icon.search')}
            onChange={(event) => setQuery(event.currentTarget.value)} />
          <select value={color} aria-label={t('dbx.button.icon.color')} onChange={(event) => setColor(event.currentTarget.value)}>
            {Object.keys(pageGlyphColors).map((name) =>
              <option key={name} value={name}>{t(`dbx.button.icon.color.${name}`)}</option>)}
          </select>
        </div>
        <div className="qdb-button-glyphs">
          {Object.keys(pageGlyphs).filter((name) => `${name} ${t(`dbx.button.icon.glyph.${name}`)}`
            .toLowerCase().includes(query.trim().toLowerCase())).map((name) => {
              const value = `quilt-icon:${name}:${color}`;
              const title = t(`dbx.button.icon.glyph.${name}`);
              return <button key={name} type="button" title={title} aria-label={title}
                className="qdb-property-icon-button" onClick={() => select(value)}><PageIconMark icon={value} /></button>;
            })}
        </div>
      </>}
    </div>}
  </div>;
}
