import { useId, useRef, useState, type ReactNode } from 'react';
import { ArrowDownUp, PanelsTopLeft, Search, SlidersHorizontal, X, type LucideIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { DatabaseFilterPicker, type DatabaseFilterPickerProps } from './DatabaseFilterPicker';
import './database-toolbar.css';

interface ToolbarCommand {
  run: () => void;
  count?: number;
}

interface Props {
  query: string;
  onQueryChange: (value: string) => void;
  filters?: DatabaseFilterPickerProps;
  sorts?: ToolbarCommand;
  onLayout?: () => void;
  onSettings?: () => void;
  lock?: ReactNode;
  children?: ReactNode;
}

export function DatabaseToolbar({ query, onQueryChange, filters, sorts, onLayout, onSettings, lock, children }: Props) {
  const { t } = useI18n();
  const searchId = useId();
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const commands: { id: string; label: string; Icon: LucideIcon; command?: ToolbarCommand }[] = [
    { id: 'sorts', label: t('dbx.sorts'), Icon: ArrowDownUp, command: sorts },
    { id: 'layout', label: t('dbx.row.layoutSettings'), Icon: PanelsTopLeft, command: onLayout ? { run: onLayout } : undefined },
  ];

  return <div className="qdb-tools" role="group" aria-label={t('dbx.header.tools')}>
    {filters && <DatabaseFilterPicker {...filters} />}
    {commands.map(({ id, label, Icon, command }) => command && (
      <button type="button" key={id} className="qdb-tool-icon" data-database-tool={id}
        data-row-layout-open={id === 'layout' ? '' : undefined}
        data-active={!!command.count || undefined}
        title={label} aria-label={label} aria-haspopup="dialog"
        aria-description={command.count ? t('dbx.header.appliedCount', { count: command.count }) : undefined}
        onClick={command.run}>
        <Icon size={16} aria-hidden="true" />
      </button>
    ))}
    <button type="button" ref={searchTrigger} className="qdb-tool-icon" data-database-tool="search"
      data-active={!!query || undefined} aria-label={t('dbx.header.openSearch')} title={t('dbx.searchRows')}
      popoverTarget={searchId} aria-controls={searchId} aria-expanded={searchOpen}>
      <Search size={16} aria-hidden="true" />
    </button>
    <div id={searchId} className="qdb-search" role="search" aria-label={t('dbx.searchRows')} popover="auto"
      onBeforeToggle={(event) => {
        const anchor = searchTrigger.current?.getBoundingClientRect();
        if (event.newState !== 'open' || !anchor) return;
        const viewportWidth = document.documentElement.clientWidth;
        const width = Math.min(248, viewportWidth - 16);
        const style = event.currentTarget.style;
        style.left = `${Math.max(8, Math.min(anchor.right - width, viewportWidth - width - 8))}px`;
        style.top = anchor.bottom + 56 <= innerHeight ? `${anchor.bottom + 6}px` : 'auto';
        style.bottom = style.top === 'auto' ? `${innerHeight - anchor.top + 6}px` : 'auto';
      }}
      onToggle={({ newState }) => {
        setSearchOpen(newState === 'open');
        if (newState === 'open') searchInput.current?.focus({ preventScroll: true });
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.hidePopover();
      }}>
      <input ref={searchInput} type="search" aria-label={t('dbx.searchRows')} placeholder={t('dbx.searchRows')}
        value={query} onChange={(event) => onQueryChange(event.currentTarget.value)} />
      {query && <button type="button" className="qdb-tool-icon" aria-label={t('search.clear')}
        onClick={() => { onQueryChange(''); searchInput.current?.focus({ preventScroll: true }); }}>
        <X size={15} aria-hidden="true" />
      </button>}
    </div>
    {onSettings && <button type="button" className="qdb-tool-icon" data-database-tool="settings"
      aria-label={t('dbx.viewSettings')} title={t('dbx.viewSettings')} aria-haspopup="dialog" onClick={onSettings}>
      <SlidersHorizontal size={16} aria-hidden="true" />
    </button>}
    {lock}
    {children}
  </div>;
}
