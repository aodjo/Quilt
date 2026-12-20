import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { GripVertical } from 'lucide-react';
import { databaseRelationDisplayPropertyAllowed, type DbProperty } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import { fetchDatabase } from '../../lib/api';
import { propertyTypeIcon } from '../../lib/databaseCells';

export type RelationSettings = NonNullable<DbProperty['relation']>;
export type RelationDisplayConfiguration = Required<Pick<RelationSettings, 'displayPropertyIds' | 'displayPropertyOrder'>>;

type PropertyDrop = { id: string; side: 'before' | 'after' };

export function RelationDisplaySettings({ anchor, relation, onChange, onClose }: {
  anchor: RefObject<HTMLButtonElement | null>;
  relation: RelationSettings;
  onChange: (databaseId: string, configuration: RelationDisplayConfiguration) => Promise<unknown>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const [properties, setProperties] = useState<DbProperty[]>();
  const [loadingError, setLoadingError] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [pending, setPending] = useState<RelationDisplayConfiguration>();
  const dragged = useRef<string>(undefined);
  const [drop, setDrop] = useState<PropertyDrop>();
  const { databaseId } = relation;
  const active = pending ?? relation;
  const selected = new Set(active.displayPropertyIds);
  const byId = new Map(properties?.map((property) => [property.id, property]));
  const titleId = properties?.find(({ type }) => type === 'title')?.id;
  const visible = (id: string) => id === titleId || selected.has(id);
  const preferred = active.displayPropertyOrder ?? [...(titleId ? [titleId] : []), ...selected];
  const ordered = [...new Set([...preferred, ...byId.keys()])].filter((id) => byId.has(id));
  const order = [...ordered.filter(visible), ...ordered.filter((id) => !visible(id))];

  useLayoutEffect(() => { close.current = onClose; }, [onClose]);
  useLayoutEffect(() => {
    const popover = panel.current;
    const trigger = anchor.current;
    const parent = trigger?.closest('.qdb-cell-popover');
    if (!popover || !trigger || !parent) return;
    const place = () => {
      const button = trigger.getBoundingClientRect();
      const bounds = parent.getBoundingClientRect();
      const edge = 8;
      const right = bounds.right + 4;
      const left = bounds.left - popover.offsetWidth - 4;
      const fitsRight = right + popover.offsetWidth <= window.innerWidth - edge;
      const x = fitsRight ? right : left >= edge ? left : button.right - popover.offsetWidth;
      popover.style.left = `${Math.max(edge, Math.min(x, window.innerWidth - popover.offsetWidth - edge))}px`;
      popover.style.top = `${Math.max(edge, Math.min(button.top, window.innerHeight - popover.offsetHeight - edge))}px`;
    };
    const toggle = () => { if (!popover.matches(':popover-open')) close.current(); };
    popover.dataset.theme = (parent as HTMLElement).dataset.theme;
    popover.showPopover();
    place();
    popover.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(popover);
    observer.observe(parent);
    popover.addEventListener('toggle', toggle);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      popover.removeEventListener('toggle', toggle);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      if (popover.matches(':popover-open')) popover.hidePopover();
    };
  }, [anchor]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchDatabase(databaseId, controller.signal).then((data) => {
      if (!controller.signal.aborted) setProperties(data.schema.properties.filter((property) =>
        property.type === 'title' || databaseRelationDisplayPropertyAllowed(property)));
    }).catch(() => {
      if (!controller.signal.aborted) setLoadingError(true);
    });
    return () => controller.abort();
  }, [databaseId]);

  const save = async (nextOrder: string[], nextVisible: Set<string>) => {
    if (pending) return;
    const configuration: RelationDisplayConfiguration = {
      displayPropertyIds: nextOrder.filter((id) => id !== titleId && nextVisible.has(id)),
      displayPropertyOrder: nextOrder,
    };
    setPending(configuration);
    setSaveError('');
    try {
      await onChange(databaseId, configuration);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t('dbx.property.saveFailed'));
    } finally {
      setPending(undefined);
    }
  };

  const toggle = (id: string, checked: boolean) => {
    const others = order.filter((propertyId) => propertyId !== id);
    const nextVisible = new Set(selected);
    if (checked) nextVisible.add(id);
    else nextVisible.delete(id);
    void save([...others.filter(visible), id, ...others.filter((propertyId) => !visible(propertyId))], nextVisible);
  };

  const move = (id: string, target: PropertyDrop) => {
    if (target.id === id || !order.includes(id) || (id === titleId && !visible(target.id))) return;
    const nextOrder = order.filter((propertyId) => propertyId !== id);
    const index = nextOrder.indexOf(target.id);
    if (index < 0) return;
    nextOrder.splice(index + (target.side === 'after' ? 1 : 0), 0, id);
    const nextVisible = new Set(selected);
    if (id !== titleId) {
      if (visible(target.id)) nextVisible.add(id);
      else nextVisible.delete(id);
    }
    if (order.every((propertyId, index) => propertyId === nextOrder[index]) && selected.has(id) === nextVisible.has(id)) return;
    void save(nextOrder, nextVisible);
  };

  const resetDrag = () => {
    dragged.current = undefined;
    setDrop(undefined);
  };

  return (
    <div ref={panel} popover="auto" tabIndex={-1} role="dialog" aria-label={t('dbx.cell.relationDisplayProperties')}
      data-relation-focus className="qdb-cell-popover qdb-relation-display-settings" onKeyDown={(event) => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault();
        onClose();
        anchor.current?.focus();
      }
      if (event.key === 'Tab' && event.target === event.currentTarget && !event.shiftKey) {
        const first = panel.current?.querySelector<HTMLElement>('[data-relation-focus]:not(:disabled)');
        if (first) {
          event.preventDefault();
          first.focus();
        }
      }
    }}>
      <div className="qdb-cell-choice-list" aria-busy={!!pending}>
        {loadingError ? <p className="qdb-cell-picker-empty" role="alert">{t('dbx.property.targetFailed')}</p>
          : !properties ? <p className="qdb-cell-picker-empty" role="status">{t('common.loading')}</p>
            : properties.length === 0 ? <p className="qdb-cell-picker-empty">{t('dbx.cell.noChoices')}</p>
              : order.map((id, index) => {
                const property = byId.get(id)!;
                return <div className="qdb-cell-option qdb-relation-display-setting" key={id}
                  data-relation-display-property={id} data-drop-side={drop?.id === id ? drop.side : undefined}
                  onDragOver={(event) => {
                    const source = dragged.current;
                    if (pending || !source || source === id || (source === titleId && !visible(id))) {
                      setDrop(undefined);
                      return;
                    }
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    const bounds = event.currentTarget.getBoundingClientRect();
                    const side = event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after';
                    if (drop?.id !== id || drop.side !== side) setDrop({ id, side });
                  }}
                  onDragLeave={(event) => {
                    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDrop(undefined);
                  }}
                  onDrop={(event) => {
                    if (!dragged.current || drop?.id !== id) return;
                    event.preventDefault();
                    move(dragged.current, drop);
                    resetDrag();
                  }}>
                  <button type="button" className="qdb-relation-display-grip" data-relation-focus
                    aria-label={t('dbx.row.moveProperty', { name: property.name })} aria-keyshortcuts="ArrowUp ArrowDown"
                    draggable={!pending && order.length > 1} aria-disabled={!!pending || order.length < 2}
                    onDragStart={(event) => {
                      dragged.current = id;
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', id);
                    }} onDragEnd={resetDrag}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                      event.preventDefault();
                      const target = order[index + (event.key === 'ArrowUp' ? -1 : 1)];
                      if (target) move(id, { id: target, side: event.key === 'ArrowUp' ? 'before' : 'after' });
                    }}>
                    <GripVertical size={13} aria-hidden="true" />
                  </button>
                  <label>
                    <span aria-hidden="true" className="qdb-relation-display-property-icon">{propertyTypeIcon(property.type)}</span>
                    <span>{property.name}</span>
                    <input type="checkbox" data-relation-focus checked={visible(id)}
                      disabled={!!pending || id === titleId}
                      onChange={(event) => toggle(id, event.target.checked)} />
                  </label>
                </div>;
              })}
        {saveError && <p className="qdb-cell-picker-empty" role="alert">{saveError}</p>}
      </div>
    </div>
  );
}
