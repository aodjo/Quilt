import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Copy, GripVertical, Plus, Sigma, Trash2 } from 'lucide-react';
import {
  DATABASE_BUTTON_TARGET_TYPES, MAX_BUTTON_CONFIRMATION_LENGTH, MAX_BUTTON_CONFIRMATIONS,
  MAX_BUTTON_NOTIFICATION_RECIPIENTS, MAX_BUTTON_OPEN_ACTIONS, MAX_BUTTON_PERSON_TARGETS,
  MAX_BUTTON_PAGE_CREATE_ACTIONS, MAX_BUTTON_PAGE_EDIT_ACTIONS, MAX_BUTTON_ROW_EDIT_ACTIONS, MAX_BUTTON_VARIABLES,
  type DbButtonConfirmation, type DbButtonCreatePage, type DbButtonEdit, type DbButtonEditMode, type DbButtonEditPages,
  type DbButtonOpen, type DbButtonSettings, type DbButtonStep, type DbButtonVariable, type DbData, type DbProperty, type DbRowOpenMode,
} from '../../../../worker/src/lib/database-types';
import {
  databaseButtonCreations, databaseButtonEdits, databaseButtonFormulaVariables, databaseButtonOpeningOrderValid, databaseButtonOpenings,
  databaseButtonSteps, databaseButtonUrl, databaseButtonVariableError,
  databaseButtonVariableNames, databaseButtonVariableScopes,
} from '../../../../worker/src/lib/database-button';
import { buttonFormulaOutputError, validateFormula } from '../../../../worker/src/lib/database-formula';
import { countFilterExpressions, filterConditions, pruneFilterExpressions } from '../../../../worker/src/lib/database-filters';
import { isCompleteDatabaseFilter } from '../../../../worker/src/lib/database-filter-match';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import { fetchWorkspace, type WorkspaceMember } from '../../lib/api';
import { computedDatabaseDateProperties } from '../../lib/databaseDateFilters';
import { prepareButtonStepCopy, removeButtonStep } from '../../lib/databaseButtonDraft';
import { useOptionalWorkspaces } from '../../workspaces';
import { CellEditor, type CellChoice } from './CellValue';
import { DatabaseButtonIconPicker } from './DatabaseButtonIconPicker';
import { DatabaseButtonMessage } from './DatabaseButtonMessage';
import { DatabaseButtonStepMenu, type ButtonStepAddition } from './DatabaseButtonStepMenu';
import { DatabaseFilterSettings } from './DatabaseFilterSettings';
import { useDatabaseChoices } from './useDatabaseChoices';

type EditableType = DbButtonEdit['propertyType'];

function ButtonStepOrder({ settings, disabled, onChange, actionsAt, copyStep, removeStep }: {
  settings: DbButtonSettings;
  disabled: boolean;
  onChange: (order: DbButtonStep[]) => void;
  actionsAt: (index: number) => ButtonStepAddition[];
  copyStep: (step: DbButtonStep) => (() => void) | undefined;
  removeStep: (step: DbButtonStep) => void;
}) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const [dragged, setDragged] = useState<DbButtonStep>();
  const order = databaseButtonSteps(settings);
  const creations = databaseButtonCreations(settings);
  const openings = databaseButtonOpenings(settings);
  if (!order.length) return null;
  const move = (step: DbButtonStep, to: number) => {
    const from = order.indexOf(step);
    if (disabled || from === -1 || to < 0 || to >= order.length || from === to) return;
    const next = order.filter((item) => item !== step);
    next.splice(to, 0, step);
    onChange(next);
  };
  const stepLabel = (step: DbButtonStep) => {
    if (step === 'editRow') return t('dbx.button.editProperty');
    if (step.startsWith('editRow:')) {
      const index = settings.rowEdits?.findIndex(({ id }) => `editRow:${id}` === step) ?? 0;
      return t('dbx.button.editRow.step', { number: index + 1 + Number(!!settings.edits?.length) });
    }
    if (step === 'create') return t('dbx.button.create.enabled');
    const creation = creations.get(step);
    if (creation) {
      const name = creation.databaseId ? pages[creation.databaseId]?.title || t('dbx.button.create.unavailable')
        : t('dbx.button.create.current');
      return t('dbx.button.create.orderLabel', { name });
    }
    if (step === 'pageIcon') return t('dbx.button.icon.action');
    if (step === 'notify') return t('dbx.button.notify.enabled');
    if (step === 'confirm') return t('dbx.button.order.confirm');
    if (step.startsWith('confirm:')) {
      const index = settings.confirmations?.findIndex(({ id }) => `confirm:${id}` === step) ?? 0;
      return t('dbx.button.confirm.step', { number: index + 1 + Number(!!settings.confirm) });
    }
    if (step === 'open') return t('dbx.button.open');
    const opening = openings.get(step);
    if (opening) {
      const name = opening.kind === 'page' ? pages[opening.pageId]?.title || t('dbx.button.open.page')
        : opening.kind === 'created' ? t('dbx.button.create.openCreated') : t(`dbx.button.open.${opening.kind}`);
      return t('dbx.button.open.orderLabel', { name });
    }
    if (step.startsWith('variables:')) {
      const group = settings.variables?.[Number(step.slice('variables:'.length))] ?? [];
      return t('dbx.button.variable.orderLabel', { names: group.map(({ name }) => name).join(', ') });
    }
    const target = settings.editPages?.[Number(step.slice('editPages:'.length))]?.databaseId;
    const name = target ? pages[target]?.title || t('dbx.button.create.unavailable') : t('dbx.button.create.current');
    return t('dbx.button.order.editPages', { name });
  };
  return <fieldset className="qdb-button-order">
    <legend>{t('dbx.button.order.title')}</legend>
    <ol>
      {order.map((step, index) => {
        const label = stepLabel(step);
        return <li key={step} data-button-step={step} onDragOver={(event) => {
          if (dragged && dragged !== step) event.preventDefault();
        }} onDrop={(event) => {
          if (!dragged) return;
          event.preventDefault();
          move(dragged, index);
          setDragged(undefined);
        }}>
          <span className="qdb-button-order-handle" draggable={!disabled && order.length > 1} onDragStart={(event) => {
            setDragged(step);
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', step);
          }} onDragEnd={() => setDragged(undefined)}>
            <GripVertical size={15} aria-hidden="true" />
          </span>
          <span>{label}</span>
          <button type="button" className="qdb-property-icon-button" disabled={index === 0}
            aria-label={t('dbx.button.order.up', { name: label })} onClick={() => move(step, index - 1)}>
            <ArrowUp size={14} aria-hidden="true" />
          </button>
          <button type="button" className="qdb-property-icon-button" disabled={index === order.length - 1}
            aria-label={t('dbx.button.order.down', { name: label })} onClick={() => move(step, index + 1)}>
            <ArrowDown size={14} aria-hidden="true" />
          </button>
          <DatabaseButtonStepMenu label={label} index={index} disabled={disabled} actionsAt={actionsAt}
            duplicate={copyStep(step)} remove={() => removeStep(step)} />
        </li>;
      })}
    </ol>
  </fieldset>;
}

export function validButtonEdits(settings: DbButtonSettings, source: readonly DbProperty[]) {
  return databaseButtonEdits(settings).every((edit) => {
    if (edit.propertyType === 'person') {
      const { mode, userIds, includeActor } = edit.people;
      const count = userIds.length + Number(!!includeActor);
      return count <= MAX_BUTTON_PERSON_TARGETS && (mode === 'replace' || count > 0);
    }
    const { formula, propertyType } = edit;
    if (formula !== undefined) return !!formula.trim() && !validateFormula(formula, true) &&
      !buttonFormulaOutputError(formula, propertyType, source);
    return !edit.mode || Array.isArray(edit.value) && edit.value.length > 0;
  });
}

function ButtonEditFormula({ formula, label, expectedType, source, variables, onChange }: {
  formula: string;
  label: string;
  expectedType?: DbProperty['type'];
  source: readonly DbProperty[];
  variables: readonly DbButtonVariable[];
  onChange: (formula: string) => void;
}) {
  const { t } = useI18n();
  const feedback = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (caret.current === undefined) return;
    input.current?.focus();
    input.current?.setSelectionRange(caret.current, caret.current);
    caret.current = undefined;
  }, [formula]);
  const formulaVariables = databaseButtonFormulaVariables(variables);
  const error = validateFormula(formula, databaseButtonVariableNames(formulaVariables)) ??
    (expectedType && buttonFormulaOutputError(formula, expectedType, source)
      ? t('dbx.button.formula.invalidResult', { type: t(`dbx.property.type.${expectedType}`) }) : null);
  return (
    <div className="qdb-button-edit-formula">
      <label>
        {label}
        <textarea ref={input} value={formula} className="qdb-property-formula" maxLength={4000} spellCheck={false}
          aria-invalid={!!error} aria-describedby={feedback}
          onChange={(event) => onChange(event.currentTarget.value)} />
      </label>
      <label>
        {t('dbx.button.formula.insertProperty')}
        <select value="" onChange={(event) => {
          if (!event.currentTarget.value) return;
          const value = event.currentTarget.value;
          const text = value.startsWith('variable:')
            ? `variable(${JSON.stringify(value.slice('variable:'.length))})`
            : `propId(${JSON.stringify(value)})`;
          const start = input.current?.selectionStart ?? formula.length;
          const end = input.current?.selectionEnd ?? start;
          caret.current = start + text.length;
          onChange(formula.slice(0, start) + text + formula.slice(end));
        }}>
          <option value="">{t('dbx.button.chooseProperty')}</option>
          {source.filter(({ type }) => type !== 'button')
            .map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          {!!formulaVariables.length && <optgroup label={t('dbx.button.variable.title')}>
            {formulaVariables.map(({ id, name }) => <option key={id} value={`variable:${id}`}>{name}</option>)}
          </optgroup>}
        </select>
      </label>
      <p id={feedback} className={error ? 'qdb-property-error' : 'qdb-property-help'} role={error ? 'status' : undefined}>
        {error || t('dbx.button.formula.sourceHelp')}
      </p>
    </div>
  );
}

function ButtonEditModeSelect({ label, mode, onChange }: {
  label: string;
  mode: DbButtonEditMode;
  onChange: (mode: DbButtonEditMode) => void;
}) {
  const { t } = useI18n();
  return <label>
    {label}
    <select value={mode} onChange={(event) => onChange(event.currentTarget.value as DbButtonEditMode)}>
      <option value="replace">{t('dbx.button.people.replace')}</option>
      <option value="add">{t('dbx.button.people.add')}</option>
      <option value="remove">{t('dbx.button.people.remove')}</option>
    </select>
  </label>;
}

function ButtonPropertyEdits({ edits = [], properties, source, variables, people, relations, label, disabled, onChange }: {
  edits?: readonly DbButtonEdit[];
  properties: readonly DbProperty[];
  source: readonly DbProperty[];
  variables: readonly DbButtonVariable[];
  people: CellChoice[];
  relations?: DbData['relationOptions'];
  label: string;
  disabled: boolean;
  onChange: (edits: DbButtonEdit[]) => void;
}) {
  const { t } = useI18n();
  const available = properties.filter(({ type, id }) =>
    DATABASE_BUTTON_TARGET_TYPES.includes(type as EditableType) && !edits.some((edit) => edit.propertyId === id));
  return <>
    {edits.map((edit) => {
      const target = properties.find(({ id, type }) => id === edit.propertyId && type === edit.propertyType);
      const name = target?.name ?? t('dbx.button.missingProperty');
      const replace = (next: DbButtonEdit) => onChange(edits.map((entry) => entry.propertyId === edit.propertyId ? next : entry));
      return (
        <div className="qdb-button-edit" key={edit.propertyId}>
          <span>{name}</span>
          <div className="qdb-button-edit-value">
            {target && (edit.propertyType === 'person' ?
              <CellEditor property={target} value={edit.people.userIds} choices={people} readOnly={disabled}
                onChange={(value) => replace({ ...edit, people: {
                  ...edit.people, userIds: Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [],
                } })} /> : edit.formula === undefined ? <>
              <CellEditor property={target} value={edit.value} choices={relations?.[target.id]} readOnly={disabled}
                onChange={(value) => replace({ ...edit, value })} />
              {edit.propertyType !== 'relation' && <button type="button" className="qdb-property-icon-button"
                aria-label={t('dbx.button.formula.use', { name })}
                onClick={() => replace({ propertyId: edit.propertyId, propertyType: edit.propertyType, mode: edit.mode, formula: '' })}>
                <Sigma size={15} aria-hidden="true" />
              </button>}
            </> : <button type="button" className="qdb-property-text-button"
              onClick={() => replace({ propertyId: edit.propertyId, propertyType: edit.propertyType, mode: edit.mode, value: null })}>
              {t('dbx.button.formula.manual')}
            </button>)}
          </div>
          <button type="button" className="qdb-property-icon-button"
            aria-label={t('dbx.button.removeEdit', { name })}
            onClick={() => onChange(edits.filter(({ propertyId }) => propertyId !== edit.propertyId))}>
            <Trash2 size={15} aria-hidden="true" />
          </button>
          {target && edit.propertyType === 'person' && <div className="qdb-button-collection-mode">
            <ButtonEditModeSelect label={t('dbx.button.people.mode')} mode={edit.people.mode}
              onChange={(mode) => replace({ ...edit, people: { ...edit.people, mode } })} />
            <label className="qdb-button-confirm-toggle">
              <input type="checkbox" checked={!!edit.people.includeActor} onChange={(event) => replace({ ...edit, people: {
                ...edit.people, includeActor: event.currentTarget.checked || undefined,
              } })} />
              {t('dbx.button.notify.includeActor')}
            </label>
          </div>}
          {target && (edit.propertyType === 'multi_select' || edit.propertyType === 'relation') &&
            <div className="qdb-button-collection-mode">
              <ButtonEditModeSelect label={t('dbx.button.list.mode', { name })} mode={edit.mode ?? 'replace'}
                onChange={(mode) => replace({ ...edit, mode: mode === 'replace' ? undefined : mode })} />
            </div>}
          {target && edit.formula !== undefined &&
            <ButtonEditFormula formula={edit.formula} expectedType={target.type} source={source} variables={variables}
              label={t('dbx.button.formula.editor', { name })}
              onChange={(formula) => replace({ ...edit, formula })} />}
        </div>
      );
    })}
    <label>
      {label}
      <select value="" disabled={disabled || !available.length || edits.length >= 30} onChange={(event) => {
        const target = available.find(({ id }) => id === event.currentTarget.value);
        if (!target) return;
        const next: DbButtonEdit = target.type === 'person'
          ? { propertyId: target.id, propertyType: 'person', people: { mode: 'replace', userIds: [] } }
          : { propertyId: target.id, propertyType: target.type as Exclude<EditableType, 'person'>, value: null };
        onChange([...edits, next]);
      }}>
        <option value="">{t('dbx.button.chooseProperty')}</option>
        {available.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>
    </label>
  </>;
}

type ButtonCreationChoice = { id?: string; label: string };

const creationChoiceValue = (id?: string) => id === undefined ? 'created' : `created:${id}`;

function ButtonVariableGroup({ step, entries, available, source, create, creationChoices, full, onChange }: {
  step: DbButtonStep;
  entries: DbButtonVariable[];
  available: readonly DbButtonVariable[];
  source: readonly DbProperty[];
  create: () => DbButtonVariable;
  creationChoices: readonly ButtonCreationChoice[];
  full: boolean;
  onChange: (entries: DbButtonVariable[]) => void;
}) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const sortedPages = Object.values(pages).sort((first, second) => first.title.localeCompare(second.title));
  return <fieldset className="qdb-button-settings qdb-button-variables" data-button-step-settings={step}>
    <legend>{t('dbx.button.variable.define')}</legend>
    {entries.map((entry) => {
      const label = entry.name.trim() || t('dbx.button.variable.name');
      const { id, name, page } = entry;
      const selectedCreation = page?.kind === 'created' ? creationChoiceValue(page.creationId) : undefined;
      const unavailableCreation = !!selectedCreation && !creationChoices.some(({ id }) => creationChoiceValue(id) === selectedCreation);
      const replace = (next: DbButtonVariable) => onChange(entries.map((current) => current.id === id ? next : current));
      return <div className="qdb-button-variable" key={entry.id}>
        <div className="qdb-button-variable-heading">
          <label>
            {t('dbx.button.variable.name')}
            <input maxLength={100} value={name} onChange={(event) => replace({ ...entry, name: event.currentTarget.value })} />
          </label>
          <button type="button" className="qdb-property-icon-button" disabled={full}
            aria-label={t('dbx.button.variable.duplicate', { name: label })}
            onClick={() => {
              const { id, name } = create();
              onChange([...entries, page ? { id, name, page } : { id, name, formula: entry.formula }]);
            }}>
            <Copy size={15} aria-hidden="true" />
          </button>
          <button type="button" className="qdb-property-icon-button"
            aria-label={t('dbx.button.variable.remove', { name: label })}
            onClick={() => onChange(entries.filter(({ id }) => id !== entry.id))}>
            <Trash2 size={15} aria-hidden="true" />
          </button>
        </div>
        <label>
          {t('dbx.button.variable.valueKind')}
          <select value={page ? 'page' : 'formula'} onChange={(event) =>
            replace(event.currentTarget.value === 'page' ? { id, name, page: { kind: 'row' } } : { id, name, formula: '' })}>
            <option value="formula">{t('dbx.button.variable.formulaValue')}</option>
            <option value="page">{t('dbx.button.variable.pageValue')}</option>
          </select>
        </label>
        {page ? <label>
          {t('dbx.button.variable.reference')}
          <select value={selectedCreation ?? (page.kind === 'page' ? `page:${page.pageId}` : page.kind)} onChange={(event) => {
            const value = event.currentTarget.value;
            if (value === 'row' || value === 'created') replace({ id, name, page: { kind: value } });
            else if (value.startsWith('created:')) replace({ id, name, page: { kind: 'created', creationId: value.slice('created:'.length) } });
            else replace({ id, name, page: { kind: 'page', pageId: value.slice('page:'.length) } });
          }}>
            <option value="row">{t('dbx.button.open.row')}</option>
            {unavailableCreation && <option value={selectedCreation}>{t('dbx.button.open.unavailable')}</option>}
            {creationChoices.map(({ id, label }) =>
              <option key={creationChoiceValue(id)} value={creationChoiceValue(id)}>{label}</option>)}
            {page.kind === 'page' && !pages[page.pageId] &&
              <option value={`page:${page.pageId}`}>{t('dbx.button.open.unavailable')}</option>}
            {sortedPages.map(({ id, title }) => <option key={id} value={`page:${id}`}>{title || t('common.untitled')}</option>)}
          </select>
        </label> : <ButtonEditFormula label={t('dbx.button.variable.formula', { name: label })} formula={entry.formula}
          source={source} variables={available} onChange={(formula) => replace({ id, name, formula })} />}
      </div>;
    })}
    <button type="button" className="qdb-property-text-button" disabled={full}
      onClick={() => onChange([...entries, create()])}>
      <Plus size={15} aria-hidden="true" />{t('dbx.button.variable.add')}
    </button>
  </fieldset>;
}

function useButtonTarget(data: DbData, targetId: string | null | undefined, load: (id: string) => Promise<DbData>) {
  const [remote, setRemote] = useState<{ id: string; data?: DbData }>();
  useEffect(() => {
    if (!targetId) return;
    let current = true;
    void load(targetId).then(
      (data) => { if (current) setRemote({ id: targetId, data }); },
      () => { if (current) setRemote({ id: targetId }); },
    );
    return () => { current = false; };
  }, [load, targetId]);
  return {
    data: !targetId ? data : remote?.id === targetId ? remote.data : undefined,
    unavailable: !!targetId && remote?.id === targetId && !remote.data,
  };
}

function ButtonDatabasePicker({ label, databaseId, onChange }: {
  label: string;
  databaseId: string | null;
  onChange: (id: string | null) => void;
}) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const available = Object.values(pages).filter(({ type, wrappedKey, permission }) =>
    type === 'database' && !wrappedKey && permission !== 'view' && permission !== 'comment');
  return <label>
    {label}
    <select value={databaseId ?? ''} onChange={(event) => onChange(event.currentTarget.value || null)}>
      <option value="">{t('dbx.button.create.current')}</option>
      {databaseId && !available.some(({ id }) => id === databaseId) &&
        <option value={databaseId}>{t('dbx.button.create.unavailable')}</option>}
      {available.map(({ id, title }) => <option key={id} value={id}>{title || t('common.untitled')}</option>)}
    </select>
  </label>;
}

function ButtonCreatePageSettings({ action, data, load, variables, people, disabled, onChange }: {
  action: DbButtonCreatePage;
  data: DbData;
  load: (id: string) => Promise<DbData>;
  variables: readonly DbButtonVariable[];
  people: CellChoice[];
  disabled: boolean;
  onChange: (action: DbButtonCreatePage) => void;
}) {
  const { t } = useI18n();
  const { data: target, unavailable } = useButtonTarget(data, action.databaseId, load);
  return <>
    <ButtonDatabasePicker label={t('dbx.button.create.database')} databaseId={action.databaseId}
      onChange={(databaseId) => onChange({ databaseId })} />
    {target ? <>
      <label>
        {t('dbx.button.create.template')}
        <select value={action.templateId === null ? 'blank' : action.templateId ? `template:${action.templateId}` : ''}
          onChange={(event) => {
            const value = event.currentTarget.value;
            onChange({ ...action, templateId: value === 'blank' ? null : value ? value.slice('template:'.length) : undefined });
          }}>
          <option value="">{t('dbx.button.create.defaultTemplate')}</option>
          <option value="blank">{t('dbx.button.create.blank')}</option>
          {target.templates?.map(({ id, name }) => <option key={id} value={`template:${id}`}>{name}</option>)}
        </select>
      </label>
      <ButtonPropertyEdits edits={action.edits} properties={target.schema.properties} source={data.schema.properties}
        variables={variables} people={people} relations={target.relationOptions} label={t('dbx.button.create.preset')} disabled={disabled}
        onChange={(edits) => onChange({ ...action, edits })} />
    </> : <p role="status" className="qdb-property-help">
      {t(unavailable ? 'dbx.button.create.unavailable' : 'common.loading')}
    </p>}
  </>;
}

export function validButtonPageEdits(actions: DbButtonSettings['editPages']) {
  return actions?.every(({ edits, selection }) => {
    if (!edits.length) return false;
    if (selection.kind === 'all') return true;
    const complete = pruneFilterExpressions(selection.filters, isCompleteDatabaseFilter);
    return complete.length > 0 &&
      countFilterExpressions(complete) === countFilterExpressions(selection.filters) &&
      filterConditions(complete).every(({ propertyId }) => !!selection.propertyTypes[propertyId]);
  }) ?? true;
}

function ButtonPageEdits({ step, action, data, load, variables, people, disabled, onChange, onRemove }: {
  step: DbButtonStep;
  action: DbButtonEditPages;
  data: DbData;
  load: (id: string) => Promise<DbData>;
  variables: readonly DbButtonVariable[];
  people: CellChoice[];
  disabled: boolean;
  onChange: (action: DbButtonEditPages) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const workspaceId = useOptionalWorkspaces()?.active.id ?? null;
  const target = useButtonTarget(data, action.databaseId, load);
  const { selection } = action;
  const properties = target.data?.schema.properties ?? [];
  const dates = useMemo(() => target.data ? computedDatabaseDateProperties(target.data) : new Set<string>(), [target.data]);
  const choices = useDatabaseChoices(target.data ?? null, selection.kind === 'filtered' ? workspaceId : null);
  return <fieldset className="qdb-button-settings qdb-button-page-edits" data-button-step-settings={step}>
    <legend>{t('dbx.button.editPages.action')}</legend>
    <ButtonDatabasePicker label={t('dbx.button.editPages.database')} databaseId={action.databaseId}
      onChange={(databaseId) => onChange({ databaseId, selection: { kind: 'all' }, edits: [] })} />
    {target.data ? <>
      <label>
        {t('dbx.button.editPages.selection')}
        <select value={selection.kind} onChange={(event) => onChange({
          ...action,
          selection: event.currentTarget.value === 'filtered'
            ? { kind: 'filtered', mode: 'and', filters: [], propertyTypes: {} }
            : { kind: 'all' },
        })}>
          <option value="all">{t('dbx.button.editPages.all')}</option>
          <option value="filtered">{t('dbx.button.editPages.filtered')}</option>
        </select>
      </label>
      {selection.kind === 'filtered' && <DatabaseFilterSettings filters={selection.filters} mode={selection.mode}
        properties={properties} computedDateProperties={dates} choices={choices} onChange={(filters, mode) => {
          const current = new Set(filterConditions(filters).map(({ propertyId }) => propertyId));
          const propertyTypes = Object.fromEntries(properties.filter(({ id }) => current.has(id))
            .map(({ id, type }) => [id, type]));
          onChange({ ...action, selection: { kind: 'filtered', filters, mode, propertyTypes } });
        }} />}
      <ButtonPropertyEdits edits={action.edits} properties={properties} source={data.schema.properties} label={t('dbx.button.editPages.property')}
        variables={variables} people={people} relations={target.data.relationOptions} disabled={disabled}
        onChange={(edits) => onChange({ ...action, edits })} />
    </> : <p className="qdb-property-help" role="status">
      {t(target.unavailable ? 'dbx.button.create.unavailable' : 'common.loading')}
    </p>}
    <button type="button" className="qdb-property-text-button" onClick={onRemove}>
      <Trash2 size={15} aria-hidden="true" />{t('dbx.button.editPages.remove')}
    </button>
  </fieldset>;
}

function useButtonWorkspaceMembers(enabled: boolean) {
  const workspaceId = useOptionalWorkspaces()?.active.id;
  const [directory, setDirectory] = useState<{ workspaceId: string; members?: WorkspaceMember[] }>();
  useEffect(() => {
    if (!enabled || !workspaceId) return;
    let active = true;
    void fetchWorkspace(workspaceId).then(
      ({ members }) => {
        if (active) setDirectory({ workspaceId, members });
      },
      () => {
        if (active) setDirectory({ workspaceId });
      },
    );
    return () => { active = false; };
  }, [enabled, workspaceId]);
  const members = directory?.workspaceId === workspaceId ? directory?.members : undefined;
  return { members, loading: !!workspaceId && directory?.workspaceId !== workspaceId };
}

type ButtonNotification = NonNullable<DbButtonSettings['notify']>;

function ButtonNotificationSettings({ notify, properties, variables, members, loadingMembers, onChange }: {
  notify: ButtonNotification;
  properties: readonly DbProperty[];
  variables: readonly DbButtonVariable[];
  members?: readonly WorkspaceMember[];
  loadingMembers: boolean;
  onChange: (notify: ButtonNotification) => void;
}) {
  const { t } = useI18n();
  const { recipients } = notify;
  const peopleProperties = properties.filter(({ type }) => type === 'person');
  const updateRecipients = (recipients: ButtonNotification['recipients']) => onChange({ ...notify, recipients });
  return <>
    <label>
      {t('dbx.button.notify.recipients')}
      <select value={recipients.kind} onChange={(event) => updateRecipients(event.currentTarget.value === 'property'
        ? { kind: 'property', propertyId: '' }
        : { kind: 'people', userIds: [] })}>
        <option value="people">{t('dbx.button.notify.people')}</option>
        <option value="property">{t('dbx.button.notify.property')}</option>
      </select>
    </label>
    {recipients.kind === 'people' ? <>
      <label className="qdb-button-confirm-toggle">
        <input type="checkbox" checked={!!recipients.includeActor}
          disabled={!recipients.includeActor && recipients.userIds.length >= MAX_BUTTON_NOTIFICATION_RECIPIENTS}
          onChange={(event) => updateRecipients({ ...recipients, includeActor: event.currentTarget.checked || undefined })} />
        {t('dbx.button.notify.includeActor')}
      </label>
      {recipients.userIds.map((userId) => {
        const member = members?.find(({ id }) => id === userId);
        const name = member?.name || member?.username || t('dbx.button.notify.unavailablePerson');
        return <div key={userId} className="qdb-button-recipient">
          <span>{name}</span>
          <button type="button" className="qdb-property-icon-button"
            aria-label={t('dbx.button.notify.removePerson', { name })}
            onClick={() => updateRecipients({ ...recipients, userIds: recipients.userIds.filter((id) => id !== userId) })}>
            <Trash2 size={15} aria-hidden="true" />
          </button>
        </div>;
      })}
      <label>
        {t('dbx.button.notify.addPerson')}
        <select value="" disabled={!members?.length ||
          recipients.userIds.length + Number(!!recipients.includeActor) >= MAX_BUTTON_NOTIFICATION_RECIPIENTS} onChange={(event) => {
          const id = event.currentTarget.value;
          if (id && !recipients.userIds.includes(id)) updateRecipients({ ...recipients, userIds: [...recipients.userIds, id] });
        }}>
          <option value="">{t('dbx.button.notify.choosePerson')}</option>
          {members?.filter(({ id }) => !recipients.userIds.includes(id)).map(({ id, name, username }) =>
            <option key={id} value={id}>{name || username}</option>)}
        </select>
      </label>
      {!members && <p className="qdb-property-help" role="status">
        {t(loadingMembers ? 'common.loading' : 'dbx.button.notify.unavailable')}
      </p>}
    </> : (
      <label>
        {t('dbx.button.notify.property')}
        <select value={recipients.propertyId}
          onChange={(event) => updateRecipients({ kind: 'property', propertyId: event.currentTarget.value })}>
          <option value="">{t('dbx.button.chooseProperty')}</option>
          {peopleProperties.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
    )}
    <DatabaseButtonMessage message={notify.message} properties={properties} members={members}
      variables={databaseButtonFormulaVariables(variables)}
      onChange={(message) => onChange({ ...notify, message })} />
  </>;
}

function ButtonOpenSettings({ destination, openCreationChoices, variables, allowUrl, onChange }: {
  destination?: DbButtonOpen;
  openCreationChoices: readonly ButtonCreationChoice[];
  variables: readonly DbButtonVariable[];
  allowUrl: boolean;
  onChange: (target: DbButtonOpen | undefined) => void;
}) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const openTarget = destination?.kind === 'created' ? creationChoiceValue(destination.creationId) : destination?.kind ?? '';
  const missingOpenCreation = destination?.kind === 'created' && !openCreationChoices
    .some(({ id }) => creationChoiceValue(id) === openTarget);
  const pageVariables = variables.filter(({ page }) => !!page);
  const destinationVariable = destination?.kind === 'variable' && pageVariables.find(({ id }) => id === destination.variableId);
  const variablePage = destinationVariable ? destinationVariable.page : undefined;
  const targetPageId = destination?.kind === 'page' ? destination.pageId : variablePage?.kind === 'page' ? variablePage.pageId : undefined;
  const targetPage = targetPageId ? pages[targetPageId] : undefined;
  const showOpenMode = destination && destination.kind !== 'url' &&
    (!targetPage || (targetPage.type === 'doc' && !targetPage.wrappedKey));
  const addressErrorId = useId();
  const invalidAddress = destination?.kind === 'url' && !!destination.url && !databaseButtonUrl(destination.url);
  const chooseDestination = (kind: string) => {
    if (kind === 'row' || kind === 'created') onChange({ kind, mode: 'center' });
    else if (kind.startsWith('created:')) onChange({ kind: 'created', mode: 'center', creationId: kind.slice('created:'.length) });
    else if (kind === 'page') onChange({ kind, pageId: '', mode: 'center' });
    else if (kind === 'url') onChange({ kind, url: '' });
    else if (kind === 'variable') onChange({ kind, variableId: pageVariables[0]?.id ?? '', mode: 'center' });
    else onChange(undefined);
  };
  return <>
    <label>
      {t('dbx.button.open')}
      <select value={openTarget} onChange={(event) => chooseDestination(event.currentTarget.value)}>
        <option value="">{t('dbx.button.open.none')}</option>
        <option value="row">{t('dbx.button.open.row')}</option>
        {missingOpenCreation && <option value={openTarget}>{t('dbx.button.open.unavailable')}</option>}
        {openCreationChoices.map(({ id, label }) =>
          <option key={creationChoiceValue(id)} value={creationChoiceValue(id)}>{label}</option>)}
        <option value="page">{t('dbx.button.open.page')}</option>
        {(allowUrl || destination?.kind === 'url') &&
          <option value="url" disabled={!allowUrl}>{t('dbx.button.open.url')}</option>}
        {!!(pageVariables.length || destination?.kind === 'variable') &&
          <option value="variable">{t('dbx.button.open.variable')}</option>}
      </select>
    </label>
    {destination?.kind === 'variable' && <label>
      {t('dbx.button.open.variableTarget')}
      <select value={destination.variableId} onChange={(event) => onChange({ ...destination, variableId: event.currentTarget.value })}>
        <option value="">{t('dbx.button.variable.choose')}</option>
        {!!destination.variableId && !destinationVariable &&
          <option value={destination.variableId}>{t('dbx.button.variable.unavailable')}</option>}
        {pageVariables.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>
    </label>}
    {showOpenMode && (
      <label>
        {t('dbx.button.open.mode')}
          <select value={destination.mode ?? 'page'} onChange={(event) => onChange({ ...destination, mode: event.currentTarget.value as DbRowOpenMode })}>
          <option value="side">{t('dbx.button.open.side')}</option>
          <option value="center">{t('dbx.button.open.center')}</option>
          <option value="page">{t('dbx.button.open.full')}</option>
        </select>
      </label>
    )}
    {destination?.kind === 'page' && (
      <label>
        {t('dbx.button.open.destination')}
        <select value={destination.pageId} onChange={(event) => {
          const pageId = event.currentTarget.value;
          const page = pages[pageId];
          onChange({ ...destination, pageId, mode: page && (page.type !== 'doc' || page.wrappedKey) ? 'page' : destination.mode });
        }}>
          <option value="">{t('dbx.button.open.choosePage')}</option>
          {destination.pageId && !pages[destination.pageId] &&
            <option value={destination.pageId}>{t('dbx.button.open.unavailable')}</option>}
          {Object.values(pages).sort((first, second) => first.title.localeCompare(second.title)).map(({ id, title }) =>
            <option key={id} value={id}>{title || t('common.untitled')}</option>)}
        </select>
      </label>
    )}
    {destination?.kind === 'url' && (
      <label>
        {t('dbx.button.open.address')}
        <input type="url" maxLength={2000} value={destination.url}
          aria-label={t('dbx.button.open.address')} aria-invalid={invalidAddress}
          aria-describedby={invalidAddress ? addressErrorId : undefined}
          onChange={(event) => onChange({ ...destination, url: event.currentTarget.value })} />
        {invalidAddress && <span id={addressErrorId} className="qdb-property-error">{t('dbx.button.open.invalidAddress')}</span>}
      </label>
    )}
  </>;
}

function ButtonConfirmationFields({ action, properties, members, variables, onChange }: {
  action: DbButtonConfirmation;
  properties: readonly DbProperty[];
  members: readonly WorkspaceMember[] | undefined;
  variables: readonly DbButtonVariable[];
  onChange: (action: DbButtonConfirmation) => void;
}) {
  const { t } = useI18n();
  return <>
    <DatabaseButtonMessage message={action.message} messageLabel={t('dbx.button.confirm.message')}
      limit={MAX_BUTTON_CONFIRMATION_LENGTH} properties={properties} members={members}
      variables={databaseButtonFormulaVariables(variables)} onChange={(message) => onChange({ ...action, message })} />
    {(['accept', 'cancel'] as const).map((field) => (
      <label key={field}>
        {t(`dbx.button.confirm.${field}`)}
        <input value={action[field]} maxLength={60} onChange={(event) => onChange({ ...action, [field]: event.currentTarget.value })} />
      </label>
    ))}
  </>;
}

export function DatabaseButtonSettings({ settings, data, loadDatabase, disabled, onChange: update }: {
  settings: DbButtonSettings;
  data: DbData;
  loadDatabase: (id: string) => Promise<DbData>;
  disabled: boolean;
  onChange: (settings: DbButtonSettings) => void;
}) {
  const { t } = useI18n();
  const form = useRef<HTMLFieldSetElement>(null);
  const focusTarget = useRef<{ kind: 'settings'; step: DbButtonStep } | { kind: 'order'; step?: DbButtonStep } | undefined>(undefined);
  useLayoutEffect(() => {
    const target = focusTarget.current;
    if (!target) return;
    focusTarget.current = undefined;
    if (target.kind === 'settings') {
      const fields = form.current?.querySelector(`[data-button-step-settings="${CSS.escape(target.step)}"]`);
      fields?.querySelector<HTMLElement>('input:enabled, textarea:enabled, select:enabled, button:enabled')?.focus();
      return;
    }
    const selector = target.step
      ? `[data-button-step="${CSS.escape(target.step)}"] [data-button-step-menu]`
      : '[data-button-label]';
    form.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [settings]);
  const extraConfirmations = settings.confirmations ?? [];
  const { user } = useAppContext();
  const hasPeopleEdits = databaseButtonEdits(settings).some(({ propertyType }) => propertyType === 'person');
  const { members, loading: loadingMembers } = useButtonWorkspaceMembers(
    hasPeopleEdits || !!(settings.notify || settings.confirm || extraConfirmations.length),
  );
  const people = (members ?? []).map(({ id, name, username }) => ({ id, title: name || username }));
  if (user && !people.some(({ id }) => id === user.id)) people.push({ id: user.id, title: user.name || user.username });
  const create = settings.create;
  const extraCreations = settings.createPages ?? [];
  const creations = databaseButtonCreations(settings);
  const order = databaseButtonSteps(settings);
  const choiceBefore = (step: DbButtonStep): ButtonCreationChoice[] => {
    const index = order.indexOf(step);
    return (index === -1 ? order : order.slice(0, index)).flatMap((item, position) => {
      const creation = creations.get(item);
      if (!creation) return [];
      const label = creations.size === 1 && creation.id === undefined ? t('dbx.button.create.openCreated')
        : t('dbx.button.create.openStep', { step: position + 1 });
      return [{ id: creation.id, label }];
    });
  };
  const pageEdits = settings.editPages ?? [];
  const rowEdits = settings.rowEdits ?? [];
  const rowEditLimit = rowEdits.length + Number(!!settings.edits?.length) >= MAX_BUTTON_ROW_EDIT_ACTIONS;
  const variableGroups = settings.variables ?? [];
  const variableScopes = databaseButtonVariableScopes(settings);
  const variablesBefore = (step: DbButtonStep) => variableScopes.get(step) ?? [];
  const allVariables = variableGroups.flat();
  const variableLimit = allVariables.length >= MAX_BUTTON_VARIABLES;
  const variableError = databaseButtonVariableError(settings);
  const newVariable = (): DbButtonVariable => {
    const names = databaseButtonVariableNames(allVariables);
    let number = 1;
    while (names.has(t('dbx.button.variable.defaultName', { number }))) number++;
    return { id: crypto.randomUUID(), name: t('dbx.button.variable.defaultName', { number }), formula: '' };
  };
  const onChange = (next: DbButtonSettings) =>
    update(next.order ? { ...next, order: databaseButtonSteps(next) } : next);
  const insertStep = (index: number, step: DbButtonStep, patch: Partial<DbButtonSettings>, focus = false) => {
    const nextOrder = [...order];
    nextOrder.splice(index, 0, step);
    if (focus) focusTarget.current = { kind: 'settings', step };
    onChange({ ...settings, ...patch, order: nextOrder });
  };
  const addRowEdit = (index: number, focus = false) => {
    const id = crypto.randomUUID();
    insertStep(index, `editRow:${id}`, { rowEdits: [...rowEdits, { id, edits: [] }] }, focus);
  };
  const changeVariables = (index: number, entries: DbButtonVariable[]) => onChange(entries.length ? {
    ...settings, variables: variableGroups.map((group, at) => at === index ? entries : group),
  } : removeButtonStep(settings, `variables:${index}`));
  const copyStep = (step: DbButtonStep) => {
    const copy = prepareButtonStepCopy(settings, step, (name, number) => number === 1
      ? t('dbx.button.variable.copyName', { name }) : t('dbx.button.variable.numberedCopyName', { name, number }));
    if (!copy) return;
    return () => {
      const next = copy();
      insertStep(order.indexOf(step) + 1, next.step, next.patch, true);
    };
  };
  const removeStep = (step: DbButtonStep) => {
    const next = removeButtonStep(settings, step);
    const remaining = databaseButtonSteps(next);
    focusTarget.current = { kind: 'order', step: remaining[Math.min(order.indexOf(step), remaining.length - 1)] };
    onChange(next);
  };
  const destination = settings.open;
  const extraOpenings = settings.openPages ?? [];
  const openings = databaseButtonOpenings(settings);
  const firstOpening = order.find((step) => openings.has(step));
  const defaultConfirmation = (): DbButtonConfirmation => ({
    message: t('dbx.button.confirmDefault'), accept: t('dbx.button.run'), cancel: t('dbx.property.cancel'),
  });
  const addConfirmation = () => {
    const id = crypto.randomUUID();
    insertStep(order.length, `confirm:${id}`, { confirmations: [...extraConfirmations, { id, ...defaultConfirmation() }] });
  };
  const actionsAt = (index: number): ButtonStepAddition[] => {
    const actions: ButtonStepAddition[] = [];
    const offer = (label: string, add: () => void) => actions.push({ label: t(label), add });
    if (!rowEditLimit) offer('dbx.button.editProperty', () => addRowEdit(index, true));
    if (creations.size < MAX_BUTTON_PAGE_CREATE_ACTIONS) offer('dbx.button.create.enabled', () => {
      if (!create) insertStep(index, 'create', { create: { databaseId: null } }, true);
      else {
        const id = crypto.randomUUID();
        insertStep(index, `createPage:${id}`, { createPages: [...extraCreations, { id, databaseId: null }] }, true);
      }
    });
    if (pageEdits.length < MAX_BUTTON_PAGE_EDIT_ACTIONS) offer('dbx.button.editPages.action', () => {
      const action: DbButtonEditPages = { databaseId: null, selection: { kind: 'all' }, edits: [] };
      insertStep(index, `editPages:${pageEdits.length}`, { editPages: [...pageEdits, action] }, true);
    });
    if (settings.pageIcon === undefined) offer('dbx.button.icon.action', () => insertStep(index, 'pageIcon', { pageIcon: '' }, true));
    if (!settings.notify) offer('dbx.button.notify.enabled', () => insertStep(index, 'notify', {
      notify: { recipients: { kind: 'people', userIds: [] }, message: '' },
    }, true));
    if (extraConfirmations.length + Number(!!settings.confirm) < MAX_BUTTON_CONFIRMATIONS) offer('dbx.button.order.confirm', () => {
      if (!settings.confirm) insertStep(index, 'confirm', { confirm: defaultConfirmation() }, true);
      else {
        const id = crypto.randomUUID();
        insertStep(index, `confirm:${id}`, { confirmations: [...extraConfirmations, { id, ...defaultConfirmation() }] }, true);
      }
    });
    const precedesUrl = firstOpening !== undefined && openings.get(firstOpening)?.kind === 'url' && index <= order.indexOf(firstOpening);
    if (openings.size < MAX_BUTTON_OPEN_ACTIONS && !precedesUrl) offer('dbx.button.open', () => {
      const target = { kind: 'row', mode: 'center' } as const;
      if (!destination) insertStep(index, 'open', { open: target }, true);
      else {
        const id = crypto.randomUUID();
        insertStep(index, `openPage:${id}`, { openPages: [...extraOpenings, { id, target }] }, true);
      }
    });
    if (!variableLimit) offer('dbx.button.variable.define', () => insertStep(index, `variables:${variableGroups.length}`, {
      variables: [...variableGroups, [newVariable()]],
    }, true));
    return actions;
  };
  return (
    <fieldset ref={form} className="qdb-button-settings" disabled={disabled}>
      <legend>{t('dbx.button.settings')}</legend>
      <label>
        {t('dbx.button.label')}
        <input data-button-label="" maxLength={100} value={settings.label ?? ''} onChange={(event) =>
          onChange({ ...settings, label: event.currentTarget.value })} />
      </label>
      {variableGroups.map((entries, index) => <ButtonVariableGroup key={index} step={`variables:${index}`} entries={entries}
        available={variablesBefore(`variables:${index}`)} source={data.schema.properties}
        full={variableLimit} create={newVariable} creationChoices={choiceBefore(`variables:${index}`)}
        onChange={(entries) => changeVariables(index, entries)} />)}
      <button type="button" className="qdb-property-text-button" disabled={variableLimit}
        onClick={() => onChange({ ...settings, variables: [...variableGroups, [newVariable()]] })}>
        <Plus size={15} aria-hidden="true" />{t('dbx.button.variable.define')}
      </button>
      <ButtonPropertyEdits edits={settings.edits} properties={data.schema.properties} source={data.schema.properties}
        variables={variablesBefore('editRow')} people={people} relations={data.relationOptions} label={t('dbx.button.editProperty')}
        disabled={disabled || (!settings.edits?.length && rowEditLimit)}
        onChange={(edits) => onChange({ ...settings, edits })} />
      {!!settings.edits?.length && <button type="button" className="qdb-property-text-button" disabled={rowEditLimit}
        onClick={copyStep('editRow')}>
        <Copy size={15} aria-hidden="true" />{t('dbx.button.editRow.duplicate')}
      </button>}
      {rowEdits.map(({ id, edits }, index) => {
        const step = `editRow:${id}` as const;
        const number = index + 1 + Number(!!settings.edits?.length);
        return <fieldset key={id} className="qdb-button-settings" data-button-step-settings={step}>
          <legend>{t('dbx.button.editRow.step', { number })}</legend>
          <ButtonPropertyEdits edits={edits} properties={data.schema.properties} source={data.schema.properties}
            variables={variablesBefore(step)} people={people} relations={data.relationOptions}
            label={t('dbx.button.editProperty')} disabled={disabled}
            onChange={(next) => onChange({
              ...settings, rowEdits: rowEdits.map((entry) => entry.id === id ? { id, edits: next } : entry),
            })} />
          <button type="button" className="qdb-property-text-button" disabled={rowEditLimit || !edits.length}
            onClick={copyStep(step)}>
            <Copy size={15} aria-hidden="true" />{t('dbx.button.editRow.duplicate')}
          </button>
          <button type="button" className="qdb-property-text-button" onClick={() => onChange(removeButtonStep(settings, step))}>
            <Trash2 size={15} aria-hidden="true" />{t('dbx.button.editRow.remove')}
          </button>
        </fieldset>;
      })}
      <button type="button" className="qdb-property-text-button" disabled={rowEditLimit}
        onClick={() => addRowEdit(order.length)}>
        <Plus size={15} aria-hidden="true" />{t('dbx.button.editRow.add')}
      </button>
      {pageEdits.map((action, index) => <ButtonPageEdits key={index} step={`editPages:${index}`} action={action} data={data}
        load={loadDatabase} variables={variablesBefore(`editPages:${index}`)} people={people} disabled={disabled} onChange={(next) => onChange({
          ...settings, editPages: pageEdits.map((action, at) => at === index ? next : action),
        })} onRemove={() => onChange(removeButtonStep(settings, `editPages:${index}`))} />)}
      <button type="button" className="qdb-property-text-button" disabled={pageEdits.length >= MAX_BUTTON_PAGE_EDIT_ACTIONS}
        onClick={() => onChange({
          ...settings, editPages: [...pageEdits, { databaseId: null, selection: { kind: 'all' }, edits: [] }],
        })}>
        <Plus size={15} aria-hidden="true" />{t('dbx.button.editPages.add')}
      </button>
      <label className="qdb-button-confirm-toggle">
        <input type="checkbox" checked={!!create} onChange={(event) => onChange(event.currentTarget.checked
          ? { ...settings, create: { databaseId: null } }
          : removeButtonStep(settings, 'create'))} />
        {t('dbx.button.create.enabled')}
      </label>
      {create && <div className="qdb-button-step-fields" data-button-step-settings="create">
        <ButtonCreatePageSettings action={create} data={data} load={loadDatabase} disabled={disabled}
          variables={variablesBefore('create')} people={people} onChange={(create) => onChange({ ...settings, create })} />
      </div>}
      {extraCreations.map((action) => <fieldset key={action.id} className="qdb-button-settings"
        data-button-step-settings={`createPage:${action.id}`}>
        <legend>{t('dbx.button.create.enabled')}</legend>
        <ButtonCreatePageSettings action={action} data={data} load={loadDatabase} disabled={disabled}
          variables={variablesBefore(`createPage:${action.id}`)} people={people} onChange={(next) => onChange({
            ...settings, createPages: extraCreations.map((current) => current.id === action.id ? { ...next, id: action.id } : current),
          })} />
        <button type="button" className="qdb-property-text-button"
          onClick={() => onChange(removeButtonStep(settings, `createPage:${action.id}`))}>
          <Trash2 size={15} aria-hidden="true" />{t('dbx.button.create.remove')}
        </button>
      </fieldset>)}
      {creations.size > 0 && <button type="button" className="qdb-property-text-button"
        disabled={creations.size >= MAX_BUTTON_PAGE_CREATE_ACTIONS} onClick={() => onChange({
          ...settings, createPages: [...extraCreations, { id: crypto.randomUUID(), databaseId: null }],
        })}>
        <Plus size={15} aria-hidden="true" />{t('dbx.button.create.add')}
      </button>}
      <label className="qdb-button-confirm-toggle">
        <input type="checkbox" checked={settings.pageIcon !== undefined} onChange={(event) =>
          onChange({ ...settings, pageIcon: event.currentTarget.checked ? '' : undefined })} />
        {t('dbx.button.icon.action')}
      </label>
      {settings.pageIcon !== undefined && <div data-button-step-settings="pageIcon">
        <DatabaseButtonIconPicker icon={settings.pageIcon} onChange={(pageIcon) => onChange({ ...settings, pageIcon })} />
      </div>}
      <label className="qdb-button-confirm-toggle">
        <input type="checkbox" checked={!!settings.notify} onChange={(event) => onChange({
          ...settings,
          notify: event.currentTarget.checked ? { recipients: { kind: 'people', userIds: [] }, message: '' } : undefined,
        })} />
        {t('dbx.button.notify.enabled')}
      </label>
      {settings.notify && <div className="qdb-button-step-fields" data-button-step-settings="notify">
        <ButtonNotificationSettings notify={settings.notify} properties={data.schema.properties}
          variables={variablesBefore('notify')} members={members} loadingMembers={loadingMembers}
          onChange={(notify) => onChange({ ...settings, notify })} />
      </div>}
      <div className="qdb-button-step-fields" data-button-step-settings="open">
        <ButtonOpenSettings destination={destination} openCreationChoices={choiceBefore('open')}
          variables={destination ? variablesBefore('open') : allVariables}
          allowUrl={firstOpening === 'open' || (!destination && (!settings.order || firstOpening === undefined))}
          onChange={(open) => onChange({ ...settings, open })} />
      </div>
      {extraOpenings.map(({ id, target }) => {
        const step = `openPage:${id}` as const;
        const changeTarget = (next?: DbButtonOpen) => onChange(next ? {
          ...settings, openPages: extraOpenings.map((entry) => entry.id !== id ? entry : { id, target: next }),
        } : removeButtonStep(settings, step));
        return <fieldset key={id} className="qdb-button-settings" data-button-step-settings={step}>
          <legend>{t('dbx.button.open')}</legend>
          <ButtonOpenSettings destination={target} openCreationChoices={choiceBefore(step)}
            variables={variablesBefore(step)} allowUrl={firstOpening === step} onChange={changeTarget} />
          <button type="button" className="qdb-property-text-button" onClick={() => changeTarget()}>
            <Trash2 size={15} aria-hidden="true" />{t('dbx.button.open.remove')}
          </button>
        </fieldset>;
      })}
      {openings.size > 0 && <button type="button" className="qdb-property-text-button" disabled={openings.size >= MAX_BUTTON_OPEN_ACTIONS}
        onClick={() => onChange({
          ...settings, openPages: [...extraOpenings, { id: crypto.randomUUID(), target: { kind: 'row', mode: 'center' } }],
        })}>
        <Plus size={15} aria-hidden="true" />{t('dbx.button.open.add')}
      </button>}
      <label className="qdb-button-confirm-toggle">
        <input type="checkbox" checked={!!settings.confirm} disabled={!settings.confirm && extraConfirmations.length >= MAX_BUTTON_CONFIRMATIONS}
          onChange={(event) => onChange({
          ...settings,
          confirm: event.currentTarget.checked ? defaultConfirmation() : undefined,
        })} />
        {t('dbx.button.requireConfirmation')}
      </label>
      {settings.confirm && <div className="qdb-button-step-fields" data-button-step-settings="confirm">
        <ButtonConfirmationFields action={settings.confirm} properties={data.schema.properties}
          members={members} variables={variablesBefore('confirm')} onChange={(confirm) => onChange({ ...settings, confirm })} />
      </div>}
      {extraConfirmations.map(({ id, ...action }, index) => <fieldset key={id} className="qdb-button-settings"
        data-button-step-settings={`confirm:${id}`}>
        <legend>{t('dbx.button.confirm.step', { number: index + 1 + Number(!!settings.confirm) })}</legend>
        <ButtonConfirmationFields action={action} properties={data.schema.properties}
          members={members} variables={variablesBefore(`confirm:${id}`)} onChange={(next) => onChange({
            ...settings, confirmations: extraConfirmations.map((entry) => entry.id === id ? { id, ...next } : entry),
          })} />
        <button type="button" className="qdb-property-text-button"
          onClick={() => onChange(removeButtonStep(settings, `confirm:${id}`))}>
          <Trash2 size={15} aria-hidden="true" />{t('dbx.button.confirm.remove')}
        </button>
      </fieldset>)}
      {(settings.confirm || extraConfirmations.length > 0) && <button type="button" className="qdb-property-text-button"
        disabled={extraConfirmations.length + Number(!!settings.confirm) >= MAX_BUTTON_CONFIRMATIONS} onClick={addConfirmation}>
        <Plus size={15} aria-hidden="true" />{t('dbx.button.confirm.add')}
      </button>}
      <ButtonStepOrder settings={settings} disabled={disabled} actionsAt={actionsAt} copyStep={copyStep} removeStep={removeStep}
        onChange={(order) => onChange({ ...settings, order })} />
      {!databaseButtonOpeningOrderValid(settings) && <p className="qdb-property-error" role="status">{t('dbx.button.open.urlOrder')}</p>}
      {variableError && <p className="qdb-property-error" role="status">{t('dbx.button.variable.invalid')}</p>}
    </fieldset>
  );
}
