import { ChevronUp, Plus } from 'lucide-react';
import type { DbData, DbRow } from '../../lib/api';
import { useI18n } from '../../i18n';
import './row-hierarchy.css';

interface Props {
  data: DbData;
  row: DbRow;
  onOpen: (row: DbRow) => void;
  onAdd?: () => void;
  onSetParent?: () => void;
}

export function SubItemRowLinks({ data, row, onOpen, onAdd, onSetParent }: Props) {
  const { t } = useI18n();
  if (!data.subItemsEnabled) return null;
  const parent = data.rows.find((entry) => entry.id === row.parentRowId);
  const children = data.rows.filter((entry) => entry.parentRowId === row.id);
  if (!parent && !children.length && !onAdd && !onSetParent) return null;
  const titleProperty = data.schema.properties.find((property) => property.type === 'title')!.id;
  const title = (entry: DbRow) => String(entry.cells[titleProperty] || t('common.untitled'));
  return (
    <section className="qdb-row-hierarchy" aria-label={t('dbx.subItems.label')}>
      {(parent || onSetParent) && (
        <div className="qdb-row-hierarchy-group">
          <span>{t('dbx.subItems.parent')}</span>
          {parent && (
            <button type="button" onClick={() => onOpen(parent)}>
              <ChevronUp size={14} aria-hidden="true" />
              {title(parent)}
            </button>
          )}
          {onSetParent && (
            <button type="button" onClick={onSetParent}>
              {t('dbx.subItems.setParent')}
            </button>
          )}
        </div>
      )}
      {(children.length > 0 || onAdd) && (
        <div className="qdb-row-hierarchy-group">
          <span>{t('dbx.subItems.label')}</span>
          {children.map((child) => (
            <button type="button" key={child.id} onClick={() => onOpen(child)}>
              {title(child)}
            </button>
          ))}
          {onAdd && (
            <button type="button" onClick={onAdd}>
              <Plus size={14} aria-hidden="true" />
              {t('dbx.subItems.add')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
