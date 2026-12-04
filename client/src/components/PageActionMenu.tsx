import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, MoreHorizontal } from 'lucide-react';
import './page-action-menu.css';

export interface PageActionMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  run: () => void;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  shortcut?: string;
}

interface Props {
  label: string;
  groups: readonly (readonly PageActionMenuItem[])[];
  triggerIcon?: ReactNode;
  className?: string;
}

function enabledItems(popup: HTMLDivElement): HTMLButtonElement[] {
  return [...popup.querySelectorAll<HTMLButtonElement>('button[data-page-action]:not(:disabled)')];
}

function positionMenu(anchor: HTMLButtonElement | null, popup: HTMLDivElement | null) {
  if (!anchor || !popup?.matches(':popover-open')) return;
  const rect = anchor.getBoundingClientRect();
  const { clientWidth, clientHeight } = document.documentElement;
  const margin = 8;
  const gap = 6;
  const below = clientHeight - rect.bottom - gap - margin;
  const above = rect.top - gap - margin;
  const height = popup.scrollHeight + (popup.offsetHeight - popup.clientHeight);
  const opensAbove = below < height && above > below;
  popup.style.maxHeight = `${Math.max(0, opensAbove ? above : below)}px`;
  const left = getComputedStyle(anchor).direction === 'rtl' ? rect.left : rect.right - popup.offsetWidth;
  popup.style.left = `${Math.max(margin, Math.min(left, clientWidth - popup.offsetWidth - margin))}px`;
  popup.style.top = `${opensAbove ? rect.top - gap - popup.offsetHeight : rect.bottom + gap}px`;
  popup.dataset.positioned = '';
}

export function PageActionMenu({ label, groups, triggerIcon, className }: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);

  const close = (returnFocus = false) => {
    if (menu.current?.matches(':popover-open')) menu.current.hidePopover();
    if (returnFocus) trigger.current?.focus({ preventScroll: true });
  };

  const open = (popup: HTMLDivElement, last = false) => {
    if (!popup.matches(':popover-open')) popup.showPopover();
    positionMenu(trigger.current, popup);
    const target = enabledItems(popup).at(last ? -1 : 0) ?? popup;
    target.focus();
  };

  useEffect(() => {
    if (!expanded) return;
    const position = () => positionMenu(trigger.current, menu.current);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [expanded]);

  const visible = groups.filter((group) => group.length);
  if (!visible.length) return null;

  return (
    <>
      <button
        ref={trigger}
        id={`${id}-trigger`}
        type="button"
        className={`page-action-menu-trigger${className ? ` ${className}` : ''}`}
        data-page-action-menu-trigger=""
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={expanded}
        aria-controls={id}
        popoverTarget={id}
        title={label}
        onClick={(event) => {
          event.preventDefault();
          const popup = menu.current;
          if (!popup) return;
          if (popup.matches(':popover-open')) close(true);
          else open(popup);
        }}
        onKeyDown={(event) => {
          const popup = menu.current;
          if (!popup || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
          event.preventDefault();
          event.stopPropagation();
          open(popup, event.key === 'ArrowUp');
        }}
      >
        <span aria-hidden="true">{triggerIcon ?? <MoreHorizontal size={17} />}</span>
      </button>
      <div
        ref={menu}
        id={id}
        role="menu"
        aria-labelledby={`${id}-trigger`}
        tabIndex={-1}
        className="page-action-menu"
        data-page-action-menu=""
        popover="auto"
        onBeforeToggle={(event) => {
          if (event.newState === 'closed') delete event.currentTarget.dataset.positioned;
        }}
        onToggle={({ currentTarget: popup }) => setExpanded(popup.matches(':popover-open'))}
        onBlur={({ currentTarget, relatedTarget }) => {
          if (relatedTarget && !currentTarget.contains(relatedTarget) && !trigger.current?.contains(relatedTarget)) close();
        }}
        onKeyDown={(event) => {
          const { key, currentTarget } = event;
          if (key === 'Escape' || key === 'Tab') {
            if (key === 'Escape') event.preventDefault();
            event.stopPropagation();
            close(true);
            return;
          }
          if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
          event.preventDefault();
          event.stopPropagation();
          const items = enabledItems(currentTarget);
          const selected = items.findIndex((item) => item === document.activeElement);
          const next = key === 'Home' || (selected < 0 && key === 'ArrowDown')
            ? 0
            : key === 'End' || selected < 0
              ? items.length - 1
              : (selected + (key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
          items[next]?.focus();
        }}
      >
        {visible.map((group) => (
          <div className="page-action-menu-group" role="group" key={group[0].id}>
            {group.map((item) => (
              <button
                key={item.id}
                data-page-action={item.id}
                role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
                aria-label={item.label}
                aria-checked={item.checked}
                aria-describedby={item.shortcut ? `${id}-${item.id}-shortcut` : undefined}
                className={`page-action-menu-item${item.danger ? ' is-danger' : ''}`}
                disabled={item.disabled}
                tabIndex={-1}
                type="button"
                onClick={() => {
                  close(true);
                  item.run();
                }}
              >
                <span className="page-action-menu-icon" aria-hidden="true">{item.icon}</span>
                <span className="page-action-menu-label">{item.label}</span>
                {item.checked && <Check className="page-action-menu-check" size={15} aria-hidden="true" />}
                {item.shortcut && <kbd id={`${id}-${item.id}-shortcut`}>{item.shortcut}</kbd>}
              </button>
            ))}
          </div>
        ))}
      </div>
    </>
  );
}
