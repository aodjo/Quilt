import { useId, useRef, useState } from 'react';
import { ListFilter, Plus } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { DbProperty } from '../../lib/api';
import { DatabasePropertyChoices } from './DatabasePropertyChoices';
import { positionPropertyPopover } from './propertyPopover';

export interface DatabaseFilterPickerProps {
  run: () => void;
  count?: number;
  active?: boolean;
  expanded?: boolean;
  variant?: 'add';
  quick?: {
    properties: readonly DbProperty[];
    onSelect: (property: DbProperty) => void;
  };
}

export function DatabaseFilterPicker({ run, count, active, expanded, variant, quick }: DatabaseFilterPickerProps) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const label = t(variant ? 'dbx.addFilter' : 'dbx.filters');
  const choose = (action: () => void) => {
    panel.current?.hidePopover();
    setOpen(false);
    action();
  };

  return <>
    <button type="button" ref={trigger} className={variant ? 'qdb-text-button qdb-add-quick-filter' : 'qdb-tool-icon'}
      data-database-tool={variant ? undefined : 'filters'}
      data-active={!!(active || count) || undefined}
      aria-label={label} title={label} aria-haspopup={expanded === undefined ? 'dialog' : undefined}
      aria-description={count ? t('dbx.header.appliedCount', { count }) : undefined}
      popoverTarget={quick ? id : undefined} aria-controls={quick ? id : undefined}
      aria-expanded={expanded ?? (quick ? open : undefined)} onClick={quick ? undefined : run}>
      {variant ? <><Plus size={13} aria-hidden="true" /> {label}</> : <ListFilter size={16} aria-hidden="true" />}
    </button>
    {quick && <div ref={panel} id={id} className="qdb-property-popover" data-database-filter-picker=""
      popover="auto" role="dialog" aria-label={t('dbx.header.chooseFilterProperty')}
      onBeforeToggle={(event) => {
        if (event.newState === 'open' && trigger.current) positionPropertyPopover(event.currentTarget, trigger.current);
      }}
      onToggle={({ newState }) => setOpen(newState === 'open')}>
      {open && <>
        <DatabasePropertyChoices label={t('dbx.header.chooseFilterProperty')} listLabel={label}
          properties={quick.properties} onSelect={(property) => choose(() => quick.onSelect(property))} />
        <button type="button" className="qdb-filter-picker-advanced" data-database-advanced-filter=""
          onClick={() => choose(run)}>
          <Plus size={15} aria-hidden="true" /> {t('dbx.header.addAdvancedFilter')}
        </button>
      </>}
    </div>}
  </>;
}
