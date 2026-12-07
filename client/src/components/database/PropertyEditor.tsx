import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronUp, Copy, Plus, Trash2, X } from 'lucide-react';
import { DATABASE_OPTION_COLORS, MAX_DATABASE_PROPERTY_NAME_LENGTH } from '../../../../worker/src/lib/database-types';
import type {
  DbAggregation,
  DbButtonSettings,
  DbData,
  DbOption,
  DbOptionColor,
  DbProperty,
  DbPropertyType,
  DbRollupAggregation,
} from '../../../../worker/src/lib/database-types';
import { databaseCalendarDateProperties, validateFormula } from '../../../../worker/src/lib/database-formula';
import { structureLockedFor } from '../../../../worker/src/lib/database';
import { isDatabaseIdPrefix, normalizeDatabaseIdPrefix, suggestDatabaseIdPrefix } from '../../../../worker/src/lib/database-unique-id';
import { databaseButtonConfirmations, databaseButtonOpeningOrderValid, databaseButtonOpenings, databaseButtonUrl, databaseButtonVariableError } from '../../../../worker/src/lib/database-button';
import {
  DATABASE_STATUS_CATEGORIES,
  DEFAULT_NEW_STATUS_OPTION_ID,
  defaultStatusOptions,
  statusCategoryForOption,
} from '../../../../worker/src/lib/database-status';
import { useI18n } from '../../i18n';
import { useAppContext } from '../../App';
import { PROPERTY_TYPES, randomDatabaseOptionColor } from '../../lib/databaseCells';
import { DatabaseButtonSettings, validButtonEdits, validButtonPageEdits } from './DatabaseButtonSettings';
import { validButtonMessage } from './DatabaseButtonMessage';
import './property-editor.css';

type StatusCategory = (typeof DATABASE_STATUS_CATEGORIES)[number];
type PropertyReview = { kind: 'default' } | { kind: 'prefix' } | { kind: 'protected' } | { kind: 'remove'; option: DbOption };
const STATUS_OPTION_COLORS: Record<StatusCategory, DbOptionColor> = {
  todo: 'gray',
  inProgress: 'blue',
  complete: 'green',
};
const categorizedOption = (option: DbOption): DbOption => ({
  ...option,
  statusCategory: statusCategoryForOption(option),
});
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
  initialType?: DbPropertyType;
  initialName?: string;
  initialIcon?: string;
  data: DbData;
  databases: Array<{ id: string; title: string }>;
  loadDatabase: (id: string) => Promise<DbData>;
  onSave: (property: DbProperty, inverseName?: string | null) => Promise<void>;
  onDuplicate?: () => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}

export function PropertyEditor({
  property,
  initialType,
  initialName,
  initialIcon,
  data,
  databases,
  loadDatabase,
  onSave,
  onDuplicate,
  onDelete,
  onClose,
}: PropertyEditorProps) {
  const { t, locale } = useI18n();
  const actorId = useAppContext().user?.id;
  const dialog = useRef<HTMLDialogElement>(null);
  const origin = useRef(document.activeElement as HTMLElement | null);
  const reviewCancel = useRef<HTMLButtonElement>(null);
  const reviewTrigger = useRef<HTMLElement | null>(null);
  const defaultStatusControl = useRef<HTMLSelectElement>(null);
  const prefixControl = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const nextOptionFocus = useRef<{ id: string; control: string }>(null);
  const [name, setName] = useState(property?.name ?? initialName ?? '');
  const [propertyId] = useState(() => property?.id ?? crypto.randomUUID());
  const [type, setType] = useState<DbPropertyType>(property?.type ?? initialType ?? 'text');
  const [options, setOptions] = useState<DbOption[]>(
    () => property?.options?.map((option) => property.type === 'status' ? categorizedOption(option) : { ...option }) ??
      (!property && initialType === 'status' ? defaultStatusOptions(locale) : []),
  );
  const [statusDefaultOptionId, setStatusDefaultOptionId] = useState(
    property?.statusDefaultOptionId ?? (!property && initialType === 'status' ? DEFAULT_NEW_STATUS_OPTION_ID : ''),
  );
  const [formula, setFormula] = useState(property?.formula ?? '');
  const [uniqueIdPrefix, setUniqueIdPrefix] = useState(property?.uniqueIdPrefix ?? '');
  const [button, setButton] = useState<DbButtonSettings>(property?.button ?? {});
  const [databaseId, setDatabaseId] = useState(property?.relation?.databaseId ?? '');
  const [relationLimit, setRelationLimit] = useState(property?.relation?.limit);
  const [inverseDraft, setInverseDraft] = useState<string | null>();
  const [relationId, setRelationId] = useState(property?.rollup?.relationPropertyId ?? '');
  const [targetPropertyId, setTargetPropertyId] = useState(property?.rollup?.propertyId ?? '');
  const [aggregation, setAggregation] = useState<DbRollupAggregation>(
    property?.rollup?.aggregation ?? 'show_original',
  );
  const [numberFormat, setNumberFormat] = useState<NonNullable<DbProperty['numberFormat']>>(
    property?.numberFormat ?? 'number',
  );
  const [personNotifications, setPersonNotifications] = useState<'users' | 'none'>(
    property?.type === 'person' ? property.personNotifications ?? 'users' : 'users',
  );
  const [target, setTarget] = useState<{ id: string; data?: DbData; error?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [review, setReview] = useState<PropertyReview | null>(null);
  const statusDefaultName = options.find(({ id }) => id === statusDefaultOptionId)?.name.trim();
  const requestReview = (action: PropertyReview) => {
    reviewTrigger.current = document.activeElement as HTMLElement | null;
    setReview(action);
  };
  const relationProperties = data.schema.properties.filter(
    (item) => item.type === 'relation' && item.id !== property?.id,
  );
  const newRelation = type === 'relation' && !property;
  const showRelationInverse = type === 'relation' && (!property || property.type === 'relation');
  const targetDatabaseId =
    type === 'rollup'
      ? (relationProperties.find((item) => item.id === relationId)?.relation?.databaseId ?? '')
      : showRelationInverse ? databaseId : '';
  const targetData = target?.id === targetDatabaseId ? target.data : undefined;
  const targetProperties = targetData?.schema.properties;
  const inversePropertyId = property?.relation?.inversePropertyId;
  const inverseProperty = targetProperties?.find(({ id }) => id === inversePropertyId);
  const inverseUnavailable = !!inversePropertyId && !!targetData && !inverseProperty;
  const sourceName = data.title || t('common.untitled');
  const newInverseName = t('dbx.property.relationInverseDefault', { name: sourceName }).slice(0, MAX_DATABASE_PROPERTY_NAME_LENGTH);
  const inverseEnabled = inverseDraft === undefined ? !!inversePropertyId : inverseDraft !== null;
  const inverseName = inverseDraft === undefined ? inverseProperty?.name ?? '' : inverseDraft ?? '';
  const stagedInverseName = typeof inverseDraft === 'string' ? inverseDraft.trim() || (newRelation ? newInverseName : '') : inverseDraft;
  const storedInverseName = inversePropertyId ? inverseProperty?.name : null;
  const requestedInverse = stagedInverseName === storedInverseName ? undefined : stagedInverseName;
  const canConfigureInverse = showRelationInverse && !inverseUnavailable && !!targetData &&
    (targetData.permission === 'full' || targetData.permission === 'edit') && !structureLockedFor(targetData, actorId);
  const dateTargets = useMemo(() => databaseCalendarDateProperties(targetProperties ?? []), [targetProperties]);
  const canRollupDateRange = dateTargets.some(({ id }) => id === targetPropertyId);
  const formulaError = type === 'formula' ? validateFormula(formula) : null;
  const selectable = ['select', 'multi_select', 'status'].includes(type);
  const titleProperty = property?.type === 'title';
  const hasOtherUniqueId = data.schema.properties.some(({ id, type }) => id !== propertyId && type === 'unique_id');
  const prefix = normalizeDatabaseIdPrefix(uniqueIdPrefix);
  const invalidPrefix = type === 'unique_id' && !isDatabaseIdPrefix(prefix);
  const invalidOptions =
    selectable &&
    (options.some((option) => !option.name.trim()) ||
      new Set(options.map((option) => option.name.trim())).size !== options.length);
  const recipients = button.notify?.recipients;
  const invalidConfiguration =
    (type === 'relation' && (!databaseId ||
      (requestedInverse !== undefined && (!canConfigureInverse || requestedInverse === '')))) ||
    (type === 'rollup' && (!relationId || !targetPropertyId ||
      (aggregation === 'date_range' && !!targetProperties && !canRollupDateRange))) ||
    (type === 'unique_id' && (invalidPrefix || hasOtherUniqueId)) ||
    (type === 'button' && (
      button.rowEdits?.some(({ edits }) => !edits.length) ||
      !validButtonPageEdits(button.editPages) ||
      !validButtonEdits(button, data.schema.properties) ||
      !!databaseButtonVariableError(button) ||
      [...databaseButtonConfirmations(button).values()].some(({ accept, cancel, message }) =>
        !accept.trim() || !cancel.trim() || !validButtonMessage(message, data.schema.properties)) ||
      !databaseButtonOpeningOrderValid(button) ||
      [...databaseButtonOpenings(button).values()].some((target) =>
        (target.kind === 'page' && !target.pageId) || (target.kind === 'url' && !databaseButtonUrl(target.url))) ||
      (button.notify && (!validButtonMessage(button.notify.message, data.schema.properties) ||
        (recipients?.kind === 'people' && !recipients.userIds.length && !recipients.includeActor) ||
        (recipients?.kind === 'property' && !data.schema.properties.some(
          ({ id, type }) => id === recipients.propertyId && type === 'person',
        ))))
    ));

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
    if (review) reviewCancel.current?.focus();
    else if (reviewTrigger.current) {
      const trigger = reviewTrigger.current.isConnected ? reviewTrigger.current : defaultStatusControl.current;
      trigger?.focus({ preventScroll: true });
      reviewTrigger.current = null;
    }
  }, [review]);
  useEffect(() => {
    const focus = nextOptionFocus.current;
    if (!focus) return;
    nextOptionFocus.current = null;
    dialog.current
      ?.querySelector<HTMLElement>(`[data-option-id="${CSS.escape(focus.id)}"] ${focus.control}`)
      ?.focus();
  }, [options]);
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
    setInverseDraft(undefined);
    if (next === 'status' && type !== 'status') {
      if (!options.length) setStatusDefaultOptionId(DEFAULT_NEW_STATUS_OPTION_ID);
      setOptions((current) => current.length ? current.map(categorizedOption) : defaultStatusOptions(locale));
    }
  };
  const statusLabel = (category: StatusCategory) => t(`dbx.statusCategory.${category}`);
  const addOption = (category?: StatusCategory) => {
    const id = crypto.randomUUID();
    const option: DbOption = { id, name: '', color: category ? STATUS_OPTION_COLORS[category] : randomDatabaseOptionColor() };
    if (category) {
      option.statusCategory = category;
      nextOptionFocus.current = { id, control: 'input' };
    }
    setOptions((current) => [...current, option]);
  };
  const editOption = (id: string, patch: Partial<Pick<DbOption, 'name' | 'color'>>) => {
    setOptions((current) => current.map((option) => option.id === id ? { ...option, ...patch } : option));
  };
  const changeStatusCategory = (id: string, category: StatusCategory) => {
    nextOptionFocus.current = { id, control: '[data-status-category-picker]' };
    setOptions((current) => {
      const moved = current.find((option) => option.id === id);
      return moved ? [
        ...current.filter(({ id }) => id !== moved.id),
        { ...moved, statusCategory: category },
      ] : current;
    });
  };
  const moveStatusOption = (id: string, category: StatusCategory, direction: -1 | 1) => {
    setOptions((current) => {
      const groupIndices = current.flatMap((option, index) =>
        statusCategoryForOption(option) === category ? [index] : []);
      const index = current.findIndex((option) => option.id === id);
      const position = groupIndices.indexOf(index);
      const adjacent = groupIndices[position + direction];
      if (position < 0 || adjacent === undefined) return current;
      const next = [...current];
      [next[index], next[adjacent]] = [next[adjacent], next[index]];
      return next;
    });
  };
  const removeOption = (id: string) => {
    if (statusDefaultOptionId === id) setStatusDefaultOptionId('');
    setOptions((current) => current.filter((item) => item.id !== id));
  };
  const requestOptionRemoval = (option: DbOption) => {
    if (type === 'status') {
      if (option.id === statusDefaultOptionId || option.id === property?.statusDefaultOptionId) {
        requestReview({ kind: 'protected' });
        return;
      }
      if (property?.options?.some(({ id }) => id === option.id)) {
        requestReview({ kind: 'remove', option });
        return;
      }
    }
    removeOption(option.id);
  };
  const save = async (confirmed = false) => {
    if (
      busy ||
      (review && !confirmed) ||
      composing.current ||
      !name.trim() ||
      formulaError ||
      invalidOptions ||
      invalidConfiguration
    )
      return;
    if (!confirmed && property?.type === 'status' && type === 'status' &&
        (property.statusDefaultOptionId ?? '') !== statusDefaultOptionId) {
      requestReview({ kind: 'default' });
      return;
    }
    if (!confirmed && property?.type === 'unique_id' && type === 'unique_id' &&
        property.uniqueIdPrefix && property.uniqueIdPrefix !== prefix) {
      requestReview({ kind: 'prefix' });
      return;
    }
    const result: DbProperty = { id: propertyId, name: name.trim(), type };
    const icon = property?.icon ?? initialIcon;
    if (icon) result.icon = icon;
    if (type === 'status') {
      if (statusDefaultOptionId || property?.statusDefaultOptionId)
        result.statusDefaultOptionId = statusDefaultOptionId || null;
      result.options = DATABASE_STATUS_CATEGORIES.flatMap((statusCategory) =>
        options.filter((option) => statusCategoryForOption(option) === statusCategory)
          .map((option) => ({ ...option, name: option.name.trim(), statusCategory })));
    } else if (selectable) {
      result.options = options.map(({ id, name, color }) => ({ id, name: name.trim(), color }));
    }
    if (type === 'number') result.numberFormat = numberFormat;
    if (type === 'person' && (personNotifications === 'none' || property?.personNotifications === 'none'))
      result.personNotifications = personNotifications;
    if (type === 'formula') result.formula = formula.trim();
    if (type === 'unique_id') result.uniqueIdPrefix = prefix;
    if (type === 'button') result.button = button;
    if (type === 'relation') result.relation = { databaseId, ...(relationLimit && { limit: relationLimit }) };
    if (type === 'rollup')
      result.rollup = { relationPropertyId: relationId, propertyId: targetPropertyId, aggregation };
    setBusy(true);
    setError('');
    try {
      await onSave(result, type === 'relation' ? requestedInverse : undefined);
      onClose();
    } catch (cause) {
      setReview(null);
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
  const duplicate = async () => {
    if (!onDuplicate || busy) return;
    setBusy(true);
    setError('');
    try {
      await onDuplicate();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.property.duplicateFailed'));
    } finally {
      setBusy(false);
    }
  };
  const renderOption = (
    option: DbOption,
    index: number,
    status?: { category: StatusCategory; first: boolean; last: boolean },
  ) => (
    <div key={option.id} className="qdb-property-option-row" data-option-id={option.id}>
      <input
        aria-label={t('dbx.property.optionName', { index: index + 1 })}
        maxLength={100}
        value={option.name}
        disabled={busy}
        onChange={(event) => editOption(option.id, { name: event.currentTarget.value })}
      />
      <select
        aria-label={t('dbx.property.optionColor', { index: index + 1 })}
        value={option.color}
        disabled={busy}
        onChange={(event) => editOption(option.id, { color: event.currentTarget.value as DbOptionColor })}
      >
        {DATABASE_OPTION_COLORS.map((color) => (
          <option key={color} value={color}>
            {t(`dbx.property.color.${color}`)}
          </option>
        ))}
      </select>
      {status && (
        <select
          aria-label={t('dbx.property.status.optionCategory', { index: index + 1 })}
          data-status-category-picker=""
          value={status.category}
          disabled={busy}
          onChange={(event) => changeStatusCategory(option.id, event.currentTarget.value as StatusCategory)}
        >
          {DATABASE_STATUS_CATEGORIES.map((category) => (
            <option key={category} value={category}>{statusLabel(category)}</option>
          ))}
        </select>
      )}
      <div className="qdb-property-option-actions">
        {status && (
          <>
            <button
              type="button"
              className="qdb-property-icon-button"
              data-status-option-move="up"
              aria-label={t('dbx.property.status.moveOptionUp', { index: index + 1 })}
              disabled={busy || status.first}
              onClick={() => moveStatusOption(option.id, status.category, -1)}
            >
              <ChevronUp size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="qdb-property-icon-button"
              data-status-option-move="down"
              aria-label={t('dbx.property.status.moveOptionDown', { index: index + 1 })}
              disabled={busy || status.last}
              onClick={() => moveStatusOption(option.id, status.category, 1)}
            >
              <ChevronDown size={15} aria-hidden="true" />
            </button>
          </>
        )}
        <button
          type="button"
          className="qdb-property-icon-button"
          aria-label={status && option.name.trim()
            ? t('dbx.property.status.removeNamedOption', { name: option.name.trim() })
            : t('dbx.property.removeOption', { index: index + 1 })}
          disabled={busy}
          onClick={() => requestOptionRemoval(option)}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
  const renderAddOption = (category?: StatusCategory) => (
    <button
      type="button"
      className="qdb-property-text-button"
      data-add-status-option={category}
      aria-label={category ? t('dbx.property.status.addToCategory', { name: statusLabel(category) }) : undefined}
      disabled={busy || options.length >= 100}
      onClick={() => addOption(category)}
    >
      <Plus size={15} aria-hidden="true" />
      {t('dbx.property.addOption')}
    </button>
  );

  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-property-dialog"
      data-status-property={type === 'status' || undefined}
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
        if (!busy && !composing.current) {
          if (review) setReview(null);
          else onClose();
        }
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget && !busy && !review) onClose();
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
            disabled={busy || !!review}
          >
            <X size={18} />
          </button>
        </header>
        <div className="qdb-property-fields" inert={!!review}>
          <label>
            {t(newRelation ? 'dbx.property.relationName' : 'dbx.property.name')}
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
              disabled={busy || titleProperty || property?.type === 'unique_id' || !!inversePropertyId}
            >
              {titleProperty && <option value="title">{t('dbx.property.type.title')}</option>}
              {PROPERTY_TYPES.map((value) => (
                <option key={value} value={value} disabled={value === 'unique_id' && hasOtherUniqueId}>
                  {t(`dbx.property.type.${value}`)}
                </option>
              ))}
            </select>
          </label>
          {selectable && (
            <fieldset className="qdb-property-options">
              <legend>{t('dbx.property.options')}</legend>
              {type === 'status' ? (
                <>
                  <label className="qdb-property-status-default">
                    {t('dbx.property.status.default')}
                    <select
                      ref={defaultStatusControl}
                      value={statusDefaultOptionId}
                      disabled={busy}
                      onChange={(event) => setStatusDefaultOptionId(event.currentTarget.value)}
                    >
                      <option value="">{t('dbx.property.status.noDefault')}</option>
                      {options.map(({ id, name }) => (
                        <option key={id} value={id}>{name.trim() || t('common.untitled')}</option>
                      ))}
                    </select>
                  </label>
                  {DATABASE_STATUS_CATEGORIES.map((category) => {
                    const group = options.flatMap((option, index) =>
                      statusCategoryForOption(option) === category ? [{ option, index }] : []);
                    return (
                      <fieldset key={category} className="qdb-property-status-category" data-status-category={category}>
                        <legend>{statusLabel(category)}</legend>
                        {group.map(({ option, index }, position) => renderOption(option, index, {
                          category,
                          first: position === 0,
                          last: position === group.length - 1,
                        }))}
                        {renderAddOption(category)}
                      </fieldset>
                    );
                  })}
                </>
              ) : (
                <>
                  {options.map((option, index) => renderOption(option, index))}
                  {renderAddOption()}
                </>
              )}
              {invalidOptions && (
                <p className="qdb-property-help">{t('dbx.property.uniqueOptions')}</p>
              )}
            </fieldset>
          )}
          {type === 'button' && (
            <DatabaseButtonSettings settings={button} data={data} loadDatabase={loadDatabase}
              disabled={busy} onChange={setButton} />
          )}
          {type === 'unique_id' && (
            <>
              <label>
                {t('dbx.property.idPrefix')}
                <input ref={prefixControl} value={uniqueIdPrefix} onChange={(event) => setUniqueIdPrefix(event.target.value)}
                  maxLength={10} disabled={busy} aria-invalid={invalidPrefix || undefined} />
                {invalidPrefix ? <span className="qdb-property-error" role="status">{t('dbx.property.invalidIdPrefix')}</span>
                  : <span className="qdb-property-help">{prefix ? `${prefix}-1, ${prefix}-2, ${prefix}-3, …` : '1, 2, 3, …'}</span>}
              </label>
              {!prefix && !property?.uniqueIdPrefix && (
                <button type="button" className="qdb-property-text-button" disabled={busy} onClick={() => {
                  setUniqueIdPrefix(suggestDatabaseIdPrefix(data.title));
                  prefixControl.current?.focus();
                }}>
                  {t('dbx.property.useSuggestedIdPrefix')}
                </button>
              )}
            </>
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
          {type === 'person' && (
            <label>
              {t('dbx.property.personNotifications')}
              <select
                data-person-notifications=""
                value={personNotifications}
                onChange={(event) => setPersonNotifications(event.currentTarget.value === 'none' ? 'none' : 'users')}
                disabled={busy}
              >
                <option value="users">{t('dbx.property.personNotifications.users')}</option>
                <option value="none">{t('dbx.property.personNotifications.none')}</option>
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
            <>
              <label>
                {t('dbx.property.relatedDatabase')}
                <select
                  value={databaseId}
                  disabled={busy || !!inversePropertyId}
                  onChange={(event) => {
                    setDatabaseId(event.target.value);
                    setInverseDraft(undefined);
                  }}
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
              <label>
                {t('dbx.property.relationLimit')}
                <select
                  value={relationLimit ?? ''}
                  disabled={busy}
                  onChange={(event) => setRelationLimit(event.target.value === '1' ? 1 : undefined)}
                >
                  <option value="">{t('dbx.property.relationLimitUnlimited')}</option>
                  <option value="1">{t('dbx.property.relationLimitOne')}</option>
                </select>
              </label>
              {showRelationInverse && (
                <>
                  <button type="button" className="qdb-column-action" role="switch" aria-checked={inverseEnabled}
                    disabled={busy || !canConfigureInverse}
                    onClick={() => setInverseDraft(inverseEnabled ? null : inverseProperty?.name ??
                      (newRelation ? '' : sourceName.slice(0, MAX_DATABASE_PROPERTY_NAME_LENGTH)))}>
                    {t(newRelation ? 'dbx.property.relationInverseAdd' : 'dbx.property.relationInverse')}
                    <span className="qdb-column-switch" aria-hidden="true" />
                  </button>
                  {inverseUnavailable && <p role="status" className="qdb-property-help">{t('dbx.property.relationInverseUnavailable')}</p>}
                  {inverseEnabled && (inverseProperty || inverseDraft !== undefined) && (
                    <label>
                      {t(newRelation ? 'dbx.property.relationInverseNewName' : 'dbx.property.relationInverseName')}
                      <input value={inverseName} placeholder={newRelation ? newInverseName : undefined}
                        maxLength={MAX_DATABASE_PROPERTY_NAME_LENGTH} disabled={busy || !canConfigureInverse}
                        onChange={(event) => setInverseDraft(event.target.value)} />
                    </label>
                  )}
                </>
              )}
            </>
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
                    if (aggregation === 'date_range') setAggregation('show_original');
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
                    onChange={(event) => {
                      const id = event.target.value;
                      setTargetPropertyId(id);
                      if (aggregation === 'date_range' && !dateTargets.some((property) => property.id === id))
                        setAggregation('show_original');
                    }}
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
                  onChange={(event) => setAggregation(event.target.value as DbRollupAggregation)}
                >
                  {AGGREGATIONS.map((value) => (
                    <option key={value} value={value}>
                      {t(`dbx.property.aggregate.${value}`)}
                    </option>
                  ))}
                  {(canRollupDateRange || aggregation === 'date_range') && (
                    <option value="date_range" disabled={!canRollupDateRange}>
                      {t('dbx.property.aggregate.date_range')}
                    </option>
                  )}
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
              <p>{t(inversePropertyId ? 'dbx.property.confirmPairedDelete' : 'dbx.property.confirmDelete')}</p>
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
        {(review?.kind === 'default' || review?.kind === 'prefix') && (
          <div className="qdb-property-default-confirm" role="group" aria-label={t(
            review.kind === 'prefix' ? 'dbx.property.confirmIdPrefix' : 'dbx.property.status.confirmDefault',
          )}>
            <p role="status">{review.kind === 'prefix' ? t('dbx.property.idPrefixChangeNotice') : (
              statusDefaultName
                ? t('dbx.property.status.defaultApplies', { name: statusDefaultName })
                : t('dbx.property.status.defaultCleared')
            )}</p>
            <button ref={reviewCancel} type="button" disabled={busy} onClick={() => setReview(null)}>
              {t('dbx.property.cancel')}
            </button>
            <button type="button" className="qdb-property-primary" disabled={busy} onClick={() => void save(true)}>
              {t(review.kind === 'prefix' ? 'dbx.property.applyIdPrefix' : 'dbx.property.status.applyDefault')}
            </button>
          </div>
        )}
        {review?.kind === 'protected' && (
          <div className="qdb-property-default-confirm">
            <p role="alert">{t('dbx.property.status.defaultProtected')}</p>
            <button ref={reviewCancel} type="button" onClick={() => setReview(null)}>
              {t('dbx.property.status.dismissProtected')}
            </button>
          </div>
        )}
        {review?.kind === 'remove' && (
          <div className="qdb-property-default-confirm" role="group" aria-label={t('dbx.property.status.confirmRemove')}>
            <p role="status">{t(statusDefaultOptionId ? 'dbx.property.status.removeOption' : 'dbx.property.status.removeWithoutDefault', {
              name: review.option.name.trim(),
            })}</p>
            <button ref={reviewCancel} type="button" onClick={() => setReview(null)}>
              {t('dbx.property.cancel')}
            </button>
            <button type="button" className="qdb-property-danger" onClick={() => {
              removeOption(review.option.id);
              setReview(null);
            }}>
              {t('dbx.property.deleteConfirm')}
            </button>
          </div>
        )}
        <footer inert={!!review}>
          {onDuplicate && (
            <button type="button" disabled={busy || confirmDelete} onClick={() => void duplicate()}>
              <Copy size={14} aria-hidden="true" />
              {t('dbx.property.duplicate')}
            </button>
          )}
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
            {t(busy ? 'dbx.property.saving' : newRelation ? 'dbx.property.relationAdd' : 'dbx.property.save')}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
