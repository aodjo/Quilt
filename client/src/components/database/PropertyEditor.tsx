import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, Trash2, X } from 'lucide-react';
import type {
  DbAggregation,
  DbColor,
  DbData,
  DbOption,
  DbProperty,
  DbPropertyType,
} from '../../../../worker/src/lib/database-types';
import { validateFormula } from '../../../../worker/src/lib/database-formula';
import { useI18n } from '../../i18n';
import './property-editor.css';

const PROPERTY_TYPES: DbPropertyType[] = [
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'checkbox',
  'url',
  'email',
  'phone_number',
  'person',
  'file',
  'formula',
  'relation',
  'rollup',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
];
const COLORS: DbColor[] = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
];
const AGGREGATIONS: DbAggregation[] = [
  'show_original',
  'unique',
  'count',
  'count_values',
  'sum',
  'average',
  'min',
  'max',
  'percent_checked',
  'earliest_date',
  'latest_date',
];

export interface PropertyEditorProps {
  property?: DbProperty;
  data: DbData;
  databases: Array<{ id: string; title: string }>;
  loadDatabase: (id: string) => Promise<DbData>;
  onSave: (property: DbProperty) => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}

export function PropertyEditor({
  property,
  data,
  databases,
  loadDatabase,
  onSave,
  onDelete,
  onClose,
}: PropertyEditorProps) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const origin = useRef(document.activeElement as HTMLElement | null);
  const composing = useRef(false);
  const [name, setName] = useState(property?.name ?? '');
  const [propertyId] = useState(() => property?.id ?? crypto.randomUUID());
  const [type, setType] = useState<DbPropertyType>(property?.type ?? 'text');
  const [options, setOptions] = useState<DbOption[]>(
    () => property?.options?.map((option) => ({ ...option })) ?? [],
  );
  const [formula, setFormula] = useState(property?.formula ?? '');
  const [databaseId, setDatabaseId] = useState(property?.relation?.databaseId ?? '');
  const [relationId, setRelationId] = useState(property?.rollup?.relationPropertyId ?? '');
  const [targetPropertyId, setTargetPropertyId] = useState(property?.rollup?.propertyId ?? '');
  const [aggregation, setAggregation] = useState<DbAggregation>(
    property?.rollup?.aggregation ?? 'show_original',
  );
  const [numberFormat, setNumberFormat] = useState<NonNullable<DbProperty['numberFormat']>>(
    property?.numberFormat ?? 'number',
  );
  const [target, setTarget] = useState<{ id: string; data?: DbData; error?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const relationProperties = data.schema.properties.filter(
    (item) => item.type === 'relation' && item.id !== property?.id,
  );
  const targetDatabaseId =
    type === 'rollup'
      ? (relationProperties.find((item) => item.id === relationId)?.relation?.databaseId ?? '')
      : '';
  const targetData = target?.id === targetDatabaseId ? target.data : undefined;
  const formulaError = type === 'formula' ? validateFormula(formula) : null;
  const selectable = ['select', 'multi_select', 'status'].includes(type);
  const titleProperty = property?.type === 'title';
  const invalidOptions =
    selectable &&
    (options.some((option) => !option.name.trim()) ||
      new Set(options.map((option) => option.name.trim())).size !== options.length);
  const invalidConfiguration =
    (type === 'relation' && !databaseId) ||
    (type === 'rollup' && (!relationId || !targetPropertyId));

  useEffect(() => {
    const element = dialog.current!,
      previous = origin.current;
    element.showModal();
    return () => {
      element.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    if (!targetDatabaseId) return;
    let active = true;
    void loadDatabase(targetDatabaseId)
      .then((result) => {
        if (active) setTarget({ id: targetDatabaseId, data: result });
      })
      .catch(() => {
        if (active) setTarget({ id: targetDatabaseId, error: true });
      });
    return () => {
      active = false;
    };
  }, [targetDatabaseId, loadDatabase]);

  const changeType = (next: DbPropertyType) => {
    setType(next);
    setError('');
    if (next === 'status' && !options.length)
      setOptions([
        { id: crypto.randomUUID(), name: t('dbx.property.status.todo'), color: 'gray' },
        { id: crypto.randomUUID(), name: t('dbx.property.status.doing'), color: 'blue' },
        { id: crypto.randomUUID(), name: t('dbx.property.status.done'), color: 'green' },
      ]);
  };
  const save = async () => {
    if (
      busy ||
      composing.current ||
      !name.trim() ||
      formulaError ||
      invalidOptions ||
      invalidConfiguration
    )
      return;
    const result: DbProperty = { id: propertyId, name: name.trim(), type };
    if (selectable)
      result.options = options.map((option) => ({ ...option, name: option.name.trim() }));
    if (type === 'number') result.numberFormat = numberFormat;
    if (type === 'formula') result.formula = formula.trim();
    if (type === 'relation') result.relation = { databaseId };
    if (type === 'rollup')
      result.rollup = { relationPropertyId: relationId, propertyId: targetPropertyId, aggregation };
    setBusy(true);
    setError('');
    try {
      await onSave(result);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.property.saveFailed'));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!onDelete || titleProperty || busy) return;
    setBusy(true);
    setError('');
    try {
      await onDelete();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.property.deleteFailed'));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-property-dialog"
      aria-labelledby="qdb-property-title"
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
      }}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy && !composing.current) onClose();
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <header>
          <h2 id="qdb-property-title">{t(property ? 'dbx.property.edit' : 'dbx.property.add')}</h2>
          <button
            type="button"
            className="qdb-property-icon-button"
            aria-label={t('dbx.property.close')}
            onClick={onClose}
            disabled={busy}
          >
            <X size={18} />
          </button>
        </header>
        <div className="qdb-property-fields">
          <label>
            {t('dbx.property.name')}
            <input
              autoFocus
              value={name}
              maxLength={100}
              onChange={(event) => setName(event.target.value)}
              disabled={busy}
            />
          </label>
          <label>
            {t('dbx.property.typeLabel')}
            <select
              value={type}
              onChange={(event) => changeType(event.target.value as DbPropertyType)}
              disabled={busy || titleProperty}
            >
              {titleProperty && <option value="title">{t('dbx.property.type.title')}</option>}
              {PROPERTY_TYPES.map((value) => (
                <option key={value} value={value}>
                  {t(`dbx.property.type.${value}`)}
                </option>
              ))}
            </select>
          </label>
          {selectable && (
            <fieldset className="qdb-property-options">
              <legend>{t('dbx.property.options')}</legend>
              {options.map((option, index) => (
                <div key={option.id} className="qdb-property-option-row">
                  <input
                    aria-label={t('dbx.property.optionName', { index: index + 1 })}
                    maxLength={100}
                    value={option.name}
                    disabled={busy}
                    onChange={(event) =>
                      setOptions((current) =>
                        current.map((item) =>
                          item.id === option.id ? { ...item, name: event.target.value } : item,
                        ),
                      )
                    }
                  />
                  <select
                    aria-label={t('dbx.property.optionColor', { index: index + 1 })}
                    value={option.color}
                    disabled={busy}
                    onChange={(event) =>
                      setOptions((current) =>
                        current.map((item) =>
                          item.id === option.id
                            ? { ...item, color: event.target.value as DbColor }
                            : item,
                        ),
                      )
                    }
                  >
                    {COLORS.map((color) => (
                      <option key={color} value={color}>
                        {t(`dbx.property.color.${color}`)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="qdb-property-icon-button"
                    aria-label={t('dbx.property.removeOption', { index: index + 1 })}
                    disabled={busy}
                    onClick={() =>
                      setOptions((current) => current.filter((item) => item.id !== option.id))
                    }
                  >
                    <X size={16} />
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="qdb-property-text-button"
                disabled={busy || options.length >= 100}
                onClick={() =>
                  setOptions((current) => [
                    ...current,
                    { id: crypto.randomUUID(), name: '', color: 'gray' },
                  ])
                }
              >
                <Plus size={15} />
                {t('dbx.property.addOption')}
              </button>
              {invalidOptions && (
                <p className="qdb-property-help">{t('dbx.property.uniqueOptions')}</p>
              )}
            </fieldset>
          )}
          {type === 'number' && (
            <label>
              {t('dbx.property.numberFormat')}
              <select
                value={numberFormat}
                onChange={(event) => setNumberFormat(event.target.value as typeof numberFormat)}
                disabled={busy}
              >
                {(['number', 'percent', 'currency'] as const).map((format) => (
                  <option key={format} value={format}>
                    {t(`dbx.property.format.${format}`)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {type === 'formula' && (
            <label>
              {t('dbx.property.formula')}
              <textarea
                className="qdb-property-formula"
                rows={4}
                spellCheck={false}
                value={formula}
                placeholder={'prop("Price") * prop("Quantity")'}
                maxLength={4096}
                disabled={busy}
                onChange={(event) => setFormula(event.target.value)}
              />
              {formulaError ? (
                <span className="qdb-property-error" role="status">
                  {formulaError}
                </span>
              ) : (
                <span className="qdb-property-help">{t('dbx.property.formulaHelp')}</span>
              )}
            </label>
          )}
          {type === 'relation' && (
            <label>
              {t('dbx.property.relatedDatabase')}
              <select
                value={databaseId}
                disabled={busy}
                onChange={(event) => setDatabaseId(event.target.value)}
              >
                <option value="">{t('dbx.property.chooseDatabase')}</option>
                {databaseId && !databases.some((item) => item.id === databaseId) && (
                  <option value={databaseId} disabled>
                    {t('dbx.property.unavailableTarget')}
                  </option>
                )}
                {databases.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title || t('common.untitled')}
                  </option>
                ))}
              </select>
            </label>
          )}
          {type === 'rollup' && (
            <>
              <label>
                {t('dbx.property.rollupRelation')}
                <select
                  value={relationId}
                  disabled={busy}
                  onChange={(event) => {
                    setRelationId(event.target.value);
                    setTargetPropertyId('');
                  }}
                >
                  <option value="">{t('dbx.property.chooseRelation')}</option>
                  {relationProperties.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
              {targetDatabaseId && (
                <label>
                  {t('dbx.property.rollupProperty')}
                  <select
                    value={targetPropertyId}
                    disabled={busy || !targetData}
                    onChange={(event) => setTargetPropertyId(event.target.value)}
                  >
                    <option value="">
                      {t(
                        !targetData && !target?.error
                          ? 'common.loading'
                          : 'dbx.property.chooseProperty',
                      )}
                    </option>
                    {targetData?.schema.properties.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {target?.id === targetDatabaseId && target.error && (
                <p className="qdb-property-error" role="alert">
                  {t('dbx.property.targetFailed')}
                </p>
              )}
              <label>
                {t('dbx.property.aggregation')}
                <select
                  value={aggregation}
                  disabled={busy}
                  onChange={(event) => setAggregation(event.target.value as DbAggregation)}
                >
                  {AGGREGATIONS.map((value) => (
                    <option key={value} value={value}>
                      {t(`dbx.property.aggregate.${value}`)}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          {error && (
            <p className="qdb-property-error" role="alert">
              {error}
            </p>
          )}
          {confirmDelete && (
            <div className="qdb-property-delete-confirm">
              <p>{t('dbx.property.confirmDelete')}</p>
              <button
                type="button"
                className="qdb-property-danger"
                disabled={busy}
                onClick={() => void remove()}
              >
                {t('dbx.property.deleteConfirm')}
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirmDelete(false)}>
                {t('dbx.property.cancel')}
              </button>
            </div>
          )}
        </div>
        <footer>
          {onDelete && !titleProperty && (
            <button
              type="button"
              className="qdb-property-danger"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={14} />
              {t('dbx.property.delete')}
            </button>
          )}
          <button type="button" disabled={busy} onClick={onClose}>
            {t('dbx.property.cancel')}
          </button>
          <button
            type="submit"
            className="qdb-property-primary"
            disabled={
              busy || !name.trim() || !!formulaError || invalidOptions || !!invalidConfiguration
            }
          >
            {t(busy ? 'dbx.property.saving' : 'dbx.property.save')}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
