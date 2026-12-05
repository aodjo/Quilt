import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Search, SlidersHorizontal, X } from 'lucide-react';
import { useI18n } from '../../i18n';
import { DatabaseFilterPicker, type DatabaseFilterPickerProps } from './DatabaseFilterPicker';
import { DatabaseSortControl, type DatabaseSortControlProps } from './DatabaseSortControl';
import './database-toolbar.css';

interface Props {
  query: string;
  onQueryChange: (value: string) => void;
  filters?: DatabaseFilterPickerProps;
  sorts?: DatabaseSortControlProps;
  onSettings?: (anchor: HTMLButtonElement) => void;
  lock?: ReactNode;
  children?: ReactNode;
}

export function DatabaseToolbar({ query, onQueryChange, filters, sorts, onSettings, lock, children }: Props) {
  const { t } = useI18n();
  const searchId = useId();
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  useLayoutEffect(() => {
    if (searchOpen) searchInput.current?.focus({ preventScroll: true });
  }, [searchOpen]);

  const clearSearch = () => {
    onQueryChange('');
    setSearchOpen(false);
    searchTrigger.current?.focus({ preventScroll: true });
  };

  return <div className="qdb-tools" role="group" aria-label={t('dbx.header.tools')}>
    {filters && <DatabaseFilterPicker {...filters} />}
    {sorts && <DatabaseSortControl key={sorts.scope} {...sorts} />}
    <div className="qdb-search" role="search" aria-label={t('dbx.searchRows')}
      onBlur={(event) => {
        if (!query && !event.currentTarget.contains(event.relatedTarget)) setSearchOpen(false);
      }}
      onKeyDown={(event) => {
        if (!searchOpen || event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        clearSearch();
      }}>
      <button type="button" ref={searchTrigger} className="qdb-tool-icon" data-database-tool="search"
        data-active={!!query || undefined} aria-label={t(searchOpen ? 'dbx.header.closeSearch' : 'dbx.header.openSearch')}
        title={t('dbx.searchRows')} aria-controls={searchId} aria-expanded={searchOpen}
        onClick={() => setSearchOpen((open) => !open)}>
        <Search size={16} aria-hidden="true" />
      </button>
      <div id={searchId} className="qdb-search-expansion" data-open={searchOpen || undefined} inert={!searchOpen}>
        <div className="qdb-search-field">
          <input ref={searchInput} type="search" aria-label={t('dbx.searchRows')}
            placeholder={t('dbx.header.searchPlaceholder')} value={query} onChange={(event) => onQueryChange(event.currentTarget.value)} />
          {query && <button type="button" className="qdb-tool-icon" aria-label={t('search.clear')} onClick={clearSearch}>
            <X size={15} aria-hidden="true" />
          </button>}
        </div>
      </div>
    </div>
    {onSettings && <button type="button" className="qdb-tool-icon" data-database-tool="settings"
      aria-label={t('dbx.viewSettings')} title={t('dbx.viewSettings')} aria-haspopup="dialog"
      onClick={(event) => onSettings(event.currentTarget)}>
      <SlidersHorizontal size={16} aria-hidden="true" />
    </button>}
    {lock}
    {children}
  </div>;
}
