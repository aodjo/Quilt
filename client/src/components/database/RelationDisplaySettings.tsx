import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { databaseRelationDisplayPropertyAllowed, type DbProperty } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import { fetchDatabase } from '../../lib/api';
import { propertyTypeIcon } from '../../lib/databaseCells';

export type RelationSettings = NonNullable<DbProperty['relation']>;

export function RelationDisplaySettings({ anchor, relation, onChange, onClose }: {
  anchor: RefObject<HTMLButtonElement | null>;
  relation: RelationSettings;
  onChange: (databaseId: string, displayPropertyIds: string[]) => Promise<unknown>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const [properties, setProperties] = useState<DbProperty[]>();
  const [loadingError, setLoadingError] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [pendingSelection, setPendingSelection] = useState<string[]>();
  const { databaseId, displayPropertyIds = [] } = relation;
  const visiblePropertyIds = pendingSelection ?? displayPropertyIds;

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

  const toggle = async (id: string, checked: boolean) => {
    const next = checked ? [...displayPropertyIds, id] : displayPropertyIds.filter((value) => value !== id);
    setPendingSelection(next);
    setSaveError('');
    try {
      await onChange(databaseId, next);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t('dbx.property.saveFailed'));
    } finally {
      setPendingSelection(undefined);
    }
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
        const first = panel.current?.querySelector<HTMLElement>('input:not(:disabled)');
        if (first) {
          event.preventDefault();
          first.focus();
        }
      }
    }}>
      <div className="qdb-cell-choice-list" aria-busy={!!pendingSelection}>
        {loadingError ? <p className="qdb-cell-picker-empty" role="alert">{t('dbx.property.targetFailed')}</p>
          : !properties ? <p className="qdb-cell-picker-empty" role="status">{t('common.loading')}</p>
            : properties.length === 0 ? <p className="qdb-cell-picker-empty">{t('dbx.cell.noChoices')}</p>
              : properties.map((property) => (
                <label className="qdb-cell-option qdb-relation-display-setting" key={property.id}>
                  <span aria-hidden="true" className="qdb-relation-display-property-icon">{propertyTypeIcon(property.type)}</span>
                  <span>{property.name}</span>
                  <input type="checkbox" data-relation-focus
                    checked={property.type === 'title' || visiblePropertyIds.includes(property.id)}
                    disabled={!!pendingSelection || property.type === 'title'}
                    onChange={(event) => void toggle(property.id, event.target.checked)} />
                </label>
              ))}
        {saveError && <p className="qdb-cell-picker-empty" role="alert">{saveError}</p>}
      </div>
    </div>
  );
}
