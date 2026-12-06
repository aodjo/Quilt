import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CalendarDays,
  ChartColumnIncreasing,
  ChartGantt,
  ClipboardList,
  Columns3,
  Copy,
  Ellipsis,
  LayoutDashboard,
  LayoutGrid,
  Link2,
  List,
  Map as MapIcon,
  Newspaper,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings2,
  Table2,
  Trash2,
} from 'lucide-react';
import type { DbView } from '../../lib/api';
import { useI18n } from '../../i18n';
import type { SidebarPinAction } from '../../hooks/useSidebarLayout';
import './database-view-tabs.css';

type ViewDisplay = 'both' | 'icon' | 'text';
type Menu = { kind: 'view'; id: string } | { kind: 'overflow' };
type TabView = Pick<DbView, 'id' | 'name' | 'type'>;

interface Props<T extends TabView> {
  views: T[];
  activeId: string;
  label: (view: T) => string;
  display: ViewDisplay;
  onSelect: (id: string) => void;
  onAdd?: () => void;
  onEdit?: (view: T) => void;
  onRename?: (view: T) => void;
  onDuplicate?: (view: T) => void;
  onDelete?: (view: T) => void;
  canDelete?: (id: string) => boolean;
  onMove?: (id: string, beforeId: string | null) => void;
  canMove?: (id: string) => boolean;
  onCopy: (view: T) => void;
  sidebarPin?: (view: T) => SidebarPinAction | undefined;
  onDisplay: (display: ViewDisplay) => void;
}

const icons = {
  table: Table2,
  board: Columns3,
  gallery: LayoutGrid,
  list: List,
  calendar: CalendarDays,
  timeline: ChartGantt,
  chart: ChartColumnIncreasing,
  map: MapIcon,
  feed: Newspaper,
  dashboard: LayoutDashboard,
  form: ClipboardList,
};

const displayOptions = [
  { value: 'both', label: 'dbx.viewMenu.displayBoth' },
  { value: 'icon', label: 'dbx.viewMenu.displayIcon' },
  { value: 'text', label: 'dbx.viewMenu.displayText' },
] as const;

function positionMenu(element: HTMLDivElement, anchor: HTMLButtonElement) {
  const rect = anchor.getBoundingClientRect();
  const gap = 5;
  const margin = 8;
  const width = element.offsetWidth;
  const height = element.offsetHeight;
  const below = innerHeight - rect.bottom;
  const top =
    below >= height + gap || below >= rect.top
      ? Math.min(rect.bottom + gap, innerHeight - height - margin)
      : rect.top - height - gap;
  element.style.top = `${Math.max(margin, top)}px`;
  element.style.left = `${Math.max(margin, Math.min(rect.left, innerWidth - width - margin))}px`;
}

export function DatabaseViewTabs<T extends TabView>({
  views,
  activeId,
  label,
  display,
  onSelect,
  onAdd,
  onEdit,
  onRename,
  onDuplicate,
  onDelete,
  canDelete,
  onMove,
  canMove,
  onCopy,
  sidebarPin,
  onDisplay,
}: Props<T>) {
  const { t } = useI18n();
  const menuId = useId();
  const navigation = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const addButton = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<Menu>();
  const [overflow, setOverflow] = useState(0);
  const dragged = useRef<string>(null);
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean }>();
  const menuView = menu?.kind === 'view' ? views.find(({ id }) => id === menu.id) : undefined;
  const menuIndex = menuView ? views.indexOf(menuView) : -1;
  const canOpenMenu = menu?.kind === 'overflow' || !!menuView;

  const closeMenu = (restoreFocus = true) => {
    const focusedAnchor = anchor.current;
    if (popup.current?.matches(':popover-open')) popup.current.hidePopover();
    setMenu(undefined);
    if (restoreFocus && focusedAnchor?.isConnected) focusedAnchor.focus({ preventScroll: true });
  };

  const openMenu = (next: Menu, trigger: HTMLButtonElement) => {
    if (
      popup.current?.matches(':popover-open') &&
      menu?.kind === next.kind &&
      (next.kind === 'overflow' || (menu.kind === 'view' && next.id === menu.id))
    ) {
      closeMenu();
      return;
    }
    anchor.current = trigger;
    setMenu(next);
  };

  useLayoutEffect(() => {
    const element = popup.current;
    const trigger = anchor.current;
    if (!element) return;
    if (!canOpenMenu || !trigger) {
      if (element.matches(':popover-open')) element.hidePopover();
      return;
    }
    if (!element.matches(':popover-open')) element.showPopover();
    const position = () => positionMenu(element, trigger);
    const dismissOutside = (event: PointerEvent) => {
      if (
        !(event.target instanceof Node) ||
        element.contains(event.target) ||
        trigger.contains(event.target)
      )
        return;
      if (element.matches(':popover-open')) element.hidePopover();
      setMenu(undefined);
    };
    position();
    element
      .querySelector<HTMLButtonElement>('button:not(:disabled)')
      ?.focus({ preventScroll: true });
    document.addEventListener('pointerdown', dismissOutside, true);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [canOpenMenu, menu]);

  useLayoutEffect(() => {
    const viewport = tabs.current;
    const nav = navigation.current;
    if (!viewport || !nav) return;
    const measure = () => {
      const widthWithoutOverflow = nav.clientWidth - (addButton.current?.offsetWidth ?? 0);
      if (viewport.scrollWidth <= widthWithoutOverflow) {
        setOverflow(0);
        return;
      }
      const bounds = viewport.getBoundingClientRect();
      const hidden = [...tabButtons.current.values()].filter((button) => {
        const rect = button.getBoundingClientRect();
        return rect.left < bounds.left - 1 || rect.right > bounds.right + 1;
      }).length;
      setOverflow(Math.max(1, hidden));
    };
    let frame = 0;
    const scheduleMeasure = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(nav);
    observer.observe(viewport);
    for (const button of tabButtons.current.values()) observer.observe(button);
    viewport.addEventListener('scroll', scheduleMeasure, { passive: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      viewport.removeEventListener('scroll', scheduleMeasure);
    };
  }, [views]);

  const scrollToTab = useCallback((id: string) => {
    const viewport = tabs.current;
    const element = tabButtons.current.get(id)?.parentElement;
    if (!viewport || !element) return;
    const bounds = viewport.getBoundingClientRect();
    const tabBounds = element.getBoundingClientRect();
    if (tabBounds.left < bounds.left) viewport.scrollLeft += tabBounds.left - bounds.left;
    else if (tabBounds.right > bounds.right) viewport.scrollLeft += tabBounds.right - bounds.right;
  }, []);

  useLayoutEffect(() => {
    scrollToTab(activeId);
  }, [activeId, scrollToTab]);

  const handleTabKey = (event: KeyboardEvent<HTMLButtonElement>, id: string, index: number) => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      openMenu({ kind: 'view', id }, event.currentTarget);
      return;
    }
    const right = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1;
    let next: number;
    switch (event.key) {
      case 'ArrowLeft':
        next = index - right;
        break;
      case 'ArrowRight':
        next = index + right;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = views.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const target = views[(next + views.length) % views.length];
    if (!target || target.id === id) return;
    onSelect(target.id);
    tabButtons.current.get(target.id)?.focus({ preventScroll: true });
  };

  const handleMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
      }
      closeMenu();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
    ];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : index + (event.key === 'ArrowDown' ? 1 : -1);
    items[(next + items.length) % items.length]?.focus();
  };

  const action = (callback: () => void) => {
    closeMenu();
    callback();
  };

  const viewPin = menuView && sidebarPin?.(menuView);
  const menuActions = menuView && [
    onRename && { label: 'dbx.viewMenu.rename', icon: Pencil, run: () => onRename(menuView) },
    onEdit && { label: 'dbx.viewMenu.edit', icon: Settings2, run: () => onEdit(menuView) },
    onDuplicate && {
      label: 'dbx.viewMenu.duplicate',
      icon: Copy,
      run: () => onDuplicate(menuView),
    },
    { label: 'dbx.viewMenu.copyLink', icon: Link2, run: () => onCopy(menuView) },
    viewPin && { label: viewPin.pinned ? 'sidebar.layout.removePin' : 'sidebar.layout.addPin',
      icon: viewPin.pinned ? PinOff : Pin, run: viewPin.run, disabled: viewPin.disabled,
      sidebarPin: viewPin.pinned ? 'delete' : 'add' },
    onMove && (!canMove || canMove(menuView.id)) &&
      views.length > 1 && {
        label: 'dbx.viewMenu.moveLeft',
        icon: ArrowLeft,
        disabled: menuIndex === 0,
        run: () => onMove(menuView.id, views[menuIndex - 1].id),
      },
    onMove && (!canMove || canMove(menuView.id)) &&
      views.length > 1 && {
        label: 'dbx.viewMenu.moveRight',
        icon: ArrowRight,
        disabled: menuIndex === views.length - 1,
        run: () => onMove(menuView.id, views[menuIndex + 2]?.id ?? null),
      },
    onDelete && (!canDelete || canDelete(menuView.id)) &&
      views.length > 1 && {
        label: 'dbx.viewMenu.delete',
        icon: Trash2,
        destructive: true,
        run: () => onDelete(menuView),
      },
  ];

  return (
    <div className="qdb-view-navigation" ref={navigation}>
      <div
        className="qdb-view-tabs"
        ref={tabs}
        role="tablist"
        aria-label={t('dbx.views')}
        data-display={display}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          )
            setDropAt(undefined);
        }}
      >
        {views.map((view, index) => {
          const Icon = icons[view.type];
          const name = label(view);
          const selected = view.id === activeId;
          const expanded = menu?.kind === 'view' && menu.id === view.id;
          return (
            <div
              key={view.id}
              className="qdb-view-tab-item"
              role="presentation"
              data-active={selected || undefined}
              data-drop={dropAt?.id === view.id ? (dropAt.after ? 'after' : 'before') : undefined}
              onDragOver={(event) => {
                if (!onMove || !dragged.current || dragged.current === view.id) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                const rect = event.currentTarget.getBoundingClientRect();
                const after = event.clientX >= rect.left + rect.width / 2;
                setDropAt((current) =>
                  current?.id === view.id && current.after === after
                    ? current
                    : { id: view.id, after },
                );
              }}
              onDrop={(event) => {
                const source = dragged.current;
                dragged.current = null;
                setDropAt(undefined);
                if (!onMove || !source || source === view.id) return;
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                const after = event.clientX >= rect.left + rect.width / 2;
                onMove(source, after ? (views[index + 1]?.id ?? null) : view.id);
              }}
            >
              <button
                type="button"
                className="qdb-view-tab"
                ref={(button) => {
                  if (button) tabButtons.current.set(view.id, button);
                  else tabButtons.current.delete(view.id);
                }}
                role="tab"
                aria-label={name}
                title={name}
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                data-view-id={view.id}
                draggable={!!onMove && (!canMove || canMove(view.id)) && views.length > 1}
                onClick={(event) => {
                  if (selected) openMenu({ kind: 'view', id: view.id }, event.currentTarget);
                  else onSelect(view.id);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openMenu({ kind: 'view', id: view.id }, event.currentTarget);
                }}
                onKeyDown={(event) => handleTabKey(event, view.id, index)}
                onDragStart={(event) => {
                  dragged.current = view.id;
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('application/x-quilt-db-view', view.id);
                  closeMenu(false);
                }}
                onDragEnd={() => {
                  dragged.current = null;
                  setDropAt(undefined);
                }}
              >
                {display !== 'text' && <Icon size={15} aria-hidden="true" />}
                {display !== 'icon' && <span>{name}</span>}
              </button>
              {selected && (
                <button
                  type="button"
                  className="qdb-view-actions-trigger"
                  aria-haspopup="menu"
                  aria-controls={menuId}
                  aria-expanded={expanded}
                  aria-label={t('dbx.viewMenu.actions', { name })}
                  onClick={(event) => openMenu({ kind: 'view', id: view.id }, event.currentTarget)}
                >
                  <Ellipsis size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {overflow > 0 && (
        <button
          type="button"
          className="qdb-view-overflow"
          aria-label={t('dbx.viewMenu.overflow', { count: overflow })}
          aria-haspopup="menu"
          aria-controls={menuId}
          aria-expanded={menu?.kind === 'overflow'}
          onClick={(event) => openMenu({ kind: 'overflow' }, event.currentTarget)}
        >
          <Ellipsis size={15} aria-hidden="true" />
          <span>{overflow}</span>
        </button>
      )}
      {onAdd && (
        <button
          ref={addButton}
          type="button"
          className="qdb-view-create"
          aria-label={t('dbx.newView')}
          onClick={onAdd}
        >
          <Plus size={16} aria-hidden="true" />
        </button>
      )}
      <div
        id={menuId}
        ref={popup}
        className="qdb-view-menu"
        popover="manual"
        role="menu"
        aria-label={
          menuView ? t('dbx.viewMenu.actions', { name: label(menuView) }) : t('dbx.views')
        }
        onKeyDown={handleMenuKey}
      >
        {menu?.kind === 'overflow' &&
          views.map((view) => {
            const Icon = icons[view.type];
            return (
              <button
                key={view.id}
                type="button"
                role="menuitemradio"
                aria-checked={view.id === activeId}
                tabIndex={-1}
                onClick={() =>
                  action(() => {
                    onSelect(view.id);
                    scrollToTab(view.id);
                  })
                }
              >
                <Icon size={15} aria-hidden="true" />
                <span>{label(view)}</span>
              </button>
            );
          })}
        {menuView && (
          <>
            {menuActions &&
              menuActions.map((item) => {
                if (!item) return null;
                const { icon: Icon } = item;
                return (
                  <button
                    key={item.label}
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className={item.destructive ? 'qdb-danger' : undefined}
                    data-database-sidebar-pin={'sidebarPin' in item ? item.sidebarPin : undefined}
                    disabled={item.disabled}
                    onClick={() => action(item.run)}
                  >
                    <Icon size={15} aria-hidden="true" />
                    <span>{t(item.label)}</span>
                  </button>
                );
              })}
            <div className="qdb-view-menu-divider" role="separator" />
            <div role="group" aria-label={t('dbx.viewMenu.display')}>
              <span className="qdb-view-menu-label" aria-hidden="true">
                {t('dbx.viewMenu.display')}
              </span>
              {displayOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="menuitemradio"
                  tabIndex={-1}
                  aria-checked={display === option.value}
                  onClick={() => action(() => onDisplay(option.value))}
                >
                  <span>{t(option.label)}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
