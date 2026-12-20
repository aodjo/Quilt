import { useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowUpRight, AtSign, CalendarClock, CalendarDays, CircleChevronDown, Hash, History, Layers3,
  Link2, List, ListOrdered, Loader, MapPin, MousePointerClick, Paperclip, Phone, Search, Sigma, Smile, SquareCheck, Text, UserRoundPen,
  UserRoundPlus, UsersRound, type LucideIcon,
} from 'lucide-react';
import { DEFAULT_NEW_STATUS_OPTION_ID, defaultStatusOptions } from '../../../../worker/src/lib/database-status';
import type { DbProperty, DbPropertyType } from '../../lib/api';
import { PROPERTY_TYPE_GROUPS, unusedDatabasePropertyName } from '../../lib/databaseCells';
import { normalizeSearch } from '../../lib/searchText';
import { useI18n } from '../../i18n';
import { EmojiPicker } from '../EmojiPicker';
import { positionPropertyPopover } from './propertyPopover';

const CONFIGURED_TYPES: readonly DbPropertyType[] = ['relation', 'rollup', 'formula'];

type PickerPropertyType = (typeof PROPERTY_TYPE_GROUPS)[number][number];
const propertyIcons: Record<PickerPropertyType, LucideIcon> = {
  text: Text,
  number: Hash,
  select: CircleChevronDown,
  multi_select: List,
  status: Loader,
  date: CalendarDays,
  person: UsersRound,
  file: Paperclip,
  checkbox: SquareCheck,
  url: Link2,
  phone_number: Phone,
  email: AtSign,
  relation: ArrowUpRight,
  rollup: Layers3,
  formula: Sigma,
  unique_id: ListOrdered,
  place: MapPin,
  button: MousePointerClick,
  created_time: CalendarClock,
  last_edited_time: History,
  created_by: UserRoundPlus,
  last_edited_by: UserRoundPen,
};

export function PropertyTypePicker({ anchor, side, properties, onCreate, onConfigure, onClose }: {
  anchor: HTMLElement;
  side?: 'left' | 'right';
  properties: readonly DbProperty[];
  onCreate: (property: DbProperty) => Promise<unknown>;
  onConfigure: (property: DbProperty) => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const popup = useRef<HTMLDivElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const typeSearch = useRef<HTMLInputElement>(null);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const [propertyId] = useState(() => crypto.randomUUID());
  const [name, setName] = useState('');
  const [icon, setIcon] = useState('');
  const [showIcons, setShowIcons] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const hasUniqueId = properties.some(({ type }) => type === 'unique_id');
  const term = normalizeSearch(query);
  const groups = PROPERTY_TYPE_GROUPS.map((group) => group.filter((type) =>
    normalizeSearch(t(`dbx.property.type.${type}`)).includes(term) || type.includes(term) || type.replaceAll('_', ' ').includes(term),
  )).filter((group) => group.length);

  useLayoutEffect(() => {
    const element = popup.current;
    if (!element || !anchor.isConnected) return;
    positionPropertyPopover(element, anchor, 436);
    if (side !== 'right') {
      const right = anchor.getBoundingClientRect().right;
      element.style.setProperty('--qdb-popover-anchor', `calc(${right}px - var(--qdb-popover-width))`);
    }
    element.showPopover();
    nameInput.current?.focus({ preventScroll: true });
  }, [anchor, side]);

  useLayoutEffect(() => {
    if (searching) typeSearch.current?.focus({ preventScroll: true });
  }, [searching]);

  const finish = () => {
    if (!popup.current?.matches(':popover-open')) return;
    popup.current.hidePopover();
    anchor.focus({ preventScroll: true });
    onClose();
  };
  const select = async (type: DbPropertyType) => {
    if (pending.current || (type === 'unique_id' && hasUniqueId)) return;
    const property: DbProperty = {
      id: propertyId, type,
      name: name.trim() || unusedDatabasePropertyName(
        properties.filter(({ id }) => id !== propertyId), t(`dbx.property.type.${type}`),
      ),
      ...(icon && { icon }),
      ...(type === 'status' && {
        options: defaultStatusOptions(locale),
        statusDefaultOptionId: DEFAULT_NEW_STATUS_OPTION_ID,
      }),
    };
    if (CONFIGURED_TYPES.includes(type)) {
      finish();
      onConfigure(property);
      return;
    }

    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await onCreate(property);
      finish();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.property.saveFailed'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const stopSearching = () => {
    setSearching(false);
    setQuery('');
    searchTrigger.current?.focus({ preventScroll: true });
  };
  const arrowToType = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'ArrowDown') return;
    event.preventDefault();
    popup.current?.querySelector<HTMLButtonElement>('[data-property-type]')?.focus();
  };

  return (
    <div ref={popup} className="qdb-property-popover qdb-property-type-picker" popover="auto" role="dialog"
      aria-label={t('dbx.property.add')} aria-busy={busy || undefined}
      onToggle={(event) => { if (event.newState === 'closed') onClose(); }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (showIcons || (searching && event.target === typeSearch.current)) {
          event.preventDefault();
          event.stopPropagation();
          if (showIcons) {
            setShowIcons(false);
            nameInput.current?.focus({ preventScroll: true });
          } else stopSearching();
        }
      }}>
      <div className="qdb-property-picker-name">
        <button type="button" className="qdb-property-picker-icon" aria-label={t('dbx.header.propertyIcon')}
          title={t('dbx.header.propertyIcon')} aria-expanded={showIcons} disabled={busy}
          onClick={() => setShowIcons((open) => !open)}>
          {icon || <Smile size={17} aria-hidden="true" />}
        </button>
        <input ref={nameInput} aria-label={t('dbx.property.name')} placeholder={t('dbx.property.namePlaceholder')}
          maxLength={200} value={name} disabled={busy} onChange={(event) => setName(event.currentTarget.value)}
          onKeyDown={arrowToType} />
      </div>
      {showIcons && <div className="qdb-column-icon-picker">
        <EmojiPicker onSelect={setIcon} onRemove={icon ? () => setIcon('') : undefined}
          onClose={() => { setShowIcons(false); nameInput.current?.focus({ preventScroll: true }); }} />
      </div>}
      <div className="qdb-property-picker-heading">
        <span>{t('dbx.property.chooseType')}</span>
        <button ref={searchTrigger} type="button" className="qdb-property-picker-icon" aria-label={t('dbx.header.searchTypes')}
          title={t('dbx.header.searchTypes')} aria-expanded={searching} disabled={busy}
          onClick={() => searching ? stopSearching() : setSearching(true)}>
          <Search size={15} aria-hidden="true" />
        </button>
      </div>
      {searching && <input ref={typeSearch} type="search" aria-label={t('dbx.header.searchTypes')}
        placeholder={t('dbx.header.searchTypes')} disabled={busy} value={query} onChange={(event) => setQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          arrowToType(event);
          if (event.key === 'Enter' && groups.length === 1 && groups[0].length === 1 &&
              !event.nativeEvent.isComposing && event.keyCode !== 229) void select(groups[0][0]);
        }} />}
      <div className="qdb-property-type-list">
        {groups.map((group) => <div className="qdb-property-type-group" key={group[0]}>
          {group.map((type) => {
            const Icon = propertyIcons[type];
            return <button type="button" key={type} data-property-type={type} disabled={busy || (type === 'unique_id' && hasUniqueId)}
              onClick={() => void select(type)}>
              <span className="qdb-property-type-icon"><Icon aria-hidden="true" size={16} /></span>
              <span>{t(`dbx.property.type.${type}`)}</span>
            </button>;
          })}
        </div>)}
        {!groups.length && <p role="status">{t('dbx.header.noTypes')}</p>}
      </div>
      {error && <p role="alert" className="qdb-error">{error}</p>}
    </div>
  );
}
