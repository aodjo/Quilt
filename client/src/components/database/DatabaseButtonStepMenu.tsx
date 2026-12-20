import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { Copy, MoreHorizontal, Plus, Trash2 } from 'lucide-react';
import { useI18n } from '../../i18n';
import { positionPropertyPopover } from './propertyPopover';

export interface ButtonStepAddition {
  label: string;
  add: () => void;
}

export function DatabaseButtonStepMenu({ label, index, disabled, actionsAt, duplicate, remove }: {
  label: string;
  index: number;
  disabled: boolean;
  actionsAt: (index: number) => ButtonStepAddition[];
  duplicate?: () => void;
  remove: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<number>();
  const [query, setQuery] = useState('');
  const menuLabel = t('dbx.button.order.actions', { name: label });
  const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase();
  const actions = position === undefined ? [] : actionsAt(position).filter(({ label }) =>
    normalize(label).includes(normalize(query.trim())));

  const positionAndFocus = useCallback(() => {
    if (!panel.current?.matches(':popover-open') || !trigger.current) return;
    positionPropertyPopover(panel.current, trigger.current, 340);
    panel.current.querySelector<HTMLElement>('input, button')?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(positionAndFocus, [positionAndFocus, position]);

  const reset = () => {
    setPosition(undefined);
    setQuery('');
  };
  const run = (action: () => void) => {
    panel.current?.hidePopover();
    action();
  };
  return <>
    <button ref={trigger} type="button" className="qdb-property-icon-button" data-button-step-menu="" popoverTarget={id}
      aria-label={menuLabel} aria-haspopup="dialog" disabled={disabled}>
      <MoreHorizontal size={16} aria-hidden="true" />
    </button>
    <div ref={panel} id={id} className="qdb-property-popover" popover="auto" role="dialog"
      aria-label={position === undefined ? menuLabel : t('dbx.button.order.chooseAction')}
      onToggle={(event) => event.currentTarget.matches(':popover-open') ? positionAndFocus() : reset()}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (position !== undefined) reset();
        else {
          event.currentTarget.hidePopover();
          trigger.current?.focus();
        }
      }}>
      {position === undefined ? <>
        <button type="button" onClick={() => setPosition(index)}>
          <Plus size={15} aria-hidden="true" />{t('dbx.button.order.addBefore')}
        </button>
        <button type="button" onClick={() => setPosition(index + 1)}>
          <Plus size={15} aria-hidden="true" />{t('dbx.button.order.addAfter')}
        </button>
        {duplicate && <button type="button" onClick={() => run(duplicate)}>
          <Copy size={15} aria-hidden="true" />{t('dbx.button.order.duplicate')}
        </button>}
        <button type="button" onClick={() => run(remove)}>
          <Trash2 size={15} aria-hidden="true" />{t('dbx.button.order.remove')}
        </button>
      </> : <>
        <input type="search" value={query} aria-label={t('dbx.button.order.searchActions')}
          placeholder={t('dbx.button.order.searchActions')} onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (actions.length === 1) panel.current?.querySelector<HTMLButtonElement>('.qdb-property-choices button')?.click();
          }} />
        <div className="qdb-property-choices">
          {actions.map(({ label, add }) => <button key={label} type="button" onClick={() => run(add)}>{label}</button>)}
          {!actions.length && <p role="status">{t('dbx.button.order.noActions')}</p>}
        </div>
      </>}
    </div>
  </>;
}
