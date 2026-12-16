import { ArrowDown, ArrowUp, Eye, EyeOff, GripVertical, CircleHelp, Trash2 } from 'lucide-react';
import { useRef } from 'react';
import type {
  DbData,
  DbGroupMode,
  DbGroupRange,
  DbGroupSettings,
  DbView,
} from '../../../../worker/src/lib/database-types';
import {
  databaseGroupModes,
  DEFAULT_DATABASE_GROUP_RANGE,
  isDatabaseGroupRange,
  isDatabaseGroupTimeZone,
  isDateRangeRollup,
} from '../../../../worker/src/lib/database-grouping';
import { useI18n } from '../../i18n';
import {
  databaseGroupLabel,
  databaseGroupMultiMode,
  getGroupProperty,
  groupBuckets,
  isBoardGroupProperty,
} from '../../lib/databaseGrouping';
import './database-groups.css';

interface Props {
  compact?: boolean;
  data: DbData;
  view: DbView;
  readOnly: boolean;
  onChange: (changes: Partial<DbView>) => void;
}

const rangeFields = ['min', 'max', 'step'] as const;
const groupingTimeZone = () => {
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return isDatabaseGroupTimeZone(timeZone) ? timeZone : 'UTC';
};

function GroupAxis({
  data,
  view,
  readOnly,
  onChange,
  compact,
  axis,
}: Props & { axis: 'group' | 'subgroup' }) {
  const { t, locale } = useI18n();
  const subgroup = axis === 'subgroup';
  const defaultSort = view.type === 'board' ? 'manual' : 'asc';
  const defaultHideEmpty = view.type !== 'board';
  const property = getGroupProperty(data, view, axis);
  const primaryProperty = getGroupProperty(data, view, 'group');
  const config = subgroup ? view.subGroupSettings : view.groupSettings;
  const settings = config && config.propertyId === property?.id ? config : undefined;
  const sort = settings?.sort ?? defaultSort;
  const mode = settings?.mode ?? 'exact';
  const dateRange = isDateRangeRollup(property);
  const modes = property ? databaseGroupModes(property)
    .filter((entry) => !dateRange || entry !== 'exact' || mode === 'exact') : [];
  const range = settings?.range ?? DEFAULT_DATABASE_GROUP_RANGE;
  const invalidRange = mode === 'numberRange' && !isDatabaseGroupRange(range);
  const properties = data.schema.properties.filter(
    (candidate) => candidate.type !== 'button' && (
      view.type !== 'board' ||
      (isBoardGroupProperty(candidate) && (!subgroup || candidate.id !== primaryProperty?.id))
    ),
  );
  const allGroups = property && !invalidRange
    ? groupBuckets(data, data.rows, property, settings, {
        label: (value, member) => databaseGroupLabel(data, property, value, t, locale, member),
        includeEmptyValues: true,
        defaultSort,
        locale,
        multiMode: databaseGroupMultiMode(view.type, property),
      })
    : [];
  const draggedGroup = useRef<string | null>(null);
  const hidden = new Set(settings?.hidden);
  const groups = compact && property?.type === 'status'
    ? allGroups.filter((group) => group.value !== null || group.rows.length || hidden.has(group.key))
    : allGroups;
  const hideEmpty = settings?.hideEmpty ?? defaultHideEmpty;
  const isHidden = (group: typeof groups[number]) =>
    hidden.has(group.key) || (compact && hideEmpty && !group.rows.length);
  const showAll = groups.some(isHidden);
  const changeSettings = (patch: Partial<DbGroupSettings>) => {
    if (!property) return;
    const next = { ...settings, ...patch, propertyId: property.id };
    onChange(subgroup ? { subGroupSettings: next } : { groupSettings: next });
  };
  const changeProperty = (id: string) => {
    const field = subgroup ? 'subGroupBy' : 'groupBy';
    const nextProperty = getGroupProperty(data, { ...view, [field]: id }, axis);
    let nextSettings: DbGroupSettings | null | undefined = null;
    if (settings?.propertyId === nextProperty?.id) nextSettings = settings;
    else if (nextProperty && databaseGroupModes(nextProperty).includes('relative')) {
      nextSettings = {
        propertyId: nextProperty.id,
        mode: 'relative',
        sort: 'asc',
        timeZone: groupingTimeZone(),
      };
    } else if (nextProperty?.type === 'number') {
      nextSettings = { propertyId: nextProperty.id, sort: 'asc' };
    }
    onChange(
      subgroup
        ? { subGroupBy: id, subGroupSettings: nextSettings }
        : {
            groupBy: id,
            groupSettings: nextSettings,
            ...(nextProperty &&
              nextProperty.id === view.subGroupBy && {
                subGroupBy: '',
                subGroupSettings: null,
              }),
          },
    );
  };
  const changeMode = (nextMode: DbGroupMode) =>
    changeSettings({
      mode: nextMode,
      weekStartsOn: undefined,
      order: undefined,
      hidden: undefined,
      ...(nextMode === 'numberRange' && { range, sort: settings?.sort ?? 'asc' }),
      ...(nextMode !== 'numberRange' && invalidRange && { range: undefined }),
      ...(nextMode === 'relative' && { timeZone: settings?.timeZone ?? groupingTimeZone() }),
    });
  const changeRange = (field: keyof DbGroupRange, value: number) =>
    changeSettings({ range: { ...range, [field]: value }, order: undefined, hidden: undefined });
  const toggleVisibility = (group: typeof groups[number]) => {
    if (compact && hideEmpty && !group.rows.length && isHidden(group)) {
      changeSettings({
        hideEmpty: false,
        hidden: groups.filter((other) => other.key !== group.key && isHidden(other)).map((other) => other.key),
      });
    } else {
      changeSettings({ hidden: hidden.has(group.key)
        ? [...hidden].filter((key) => key !== group.key) : [...hidden, group.key] });
    }
  };
  const move = (index: number, target: number) => {
    if (index < 0 || index === target || target < 0 || target >= groups.length) return;
    const order = groups.map(({ key }) => key);
    const [key] = order.splice(index, 1);
    order.splice(target, 0, key);
    changeSettings({ order, sort: 'manual' });
  };
  const key = (normal: string, sub: string) => t(`dbx.group.${subgroup ? sub : normal}`);
  const propertyLabel = compact ? t('dbx.group.by') : key('property', 'subProperty');
  const sortLabel = compact ? t('dbx.group.sortBy') : key('sort', 'subSort');
  const modeLabel = compact && property?.type === 'status' ? t('dbx.group.statusBy') : dateRange ? t('dbx.group.dateBy') : key('mode', 'subMode');
  return (
    <fieldset className="qdb-group-settings" data-group-axis={axis} disabled={readOnly}>
      <legend>{key('settings', 'subSettings')}</legend>
      <label>
        {propertyLabel}
        <select
          aria-label={propertyLabel}
          value={(subgroup ? view.subGroupBy : view.groupBy) ?? ''}
          onChange={(event) => changeProperty(event.target.value)}
        >
          <option value="">
            {subgroup
              ? t('dbx.group.noSubgroup')
              : view.type === 'board'
                ? t('dbx.automatic')
                : t('dbx.noGroup')}
          </option>
          {properties.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {property && (
        <>
          {modes.length > 1 && (
            <label>
              {modeLabel}
              <select
                data-group-field="mode"
                aria-label={modeLabel}
                value={mode}
                onChange={(event) => changeMode(event.currentTarget.value as DbGroupMode)}
              >
                {modes.map((entry) => (
                  <option key={entry} value={entry}>
                    {t(
                      entry === 'exact' && property.type === 'status'
                        ? compact ? 'dbx.group.options' : 'dbx.group.mode.statusOption'
                        : entry === 'exact' && property.type === 'number'
                          ? 'dbx.group.mode.unique'
                          : entry === 'relative' && dateRange
                            ? 'dbx.group.relativeDate'
                            : `dbx.group.mode.${entry}`,
                    )}
                  </option>
                ))}
              </select>
            </label>
          )}
          {mode === 'numberRange' && (
            <div className="qdb-group-range" key={property.id}>
              {rangeFields.map((field) => (
                <label key={field}>
                  {t(`dbx.group.range.${field}`)}
                  <input
                    data-group-field={`range-${field}`}
                    type="number"
                    step="any"
                    defaultValue={Number.isFinite(range[field]) ? range[field] : ''}
                    aria-invalid={invalidRange || undefined}
                    onChange={(event) => changeRange(field, event.currentTarget.valueAsNumber)}
                  />
                </label>
              ))}
            </div>
          )}
          <label>
            {sortLabel}
            <select
              aria-label={sortLabel}
              value={sort}
              onChange={(event) =>
                changeSettings({ sort: event.target.value as DbGroupSettings['sort'] })
              }
            >
              <option value="manual">{t('dbx.group.manual')}</option>
              <option value="asc">{t(dateRange ? 'dbx.group.oldestFirst' : 'dbx.ascending')}</option>
              <option value="desc">{t(dateRange ? 'dbx.group.newestFirst' : 'dbx.descending')}</option>
            </select>
          </label>
          <label className="qdb-group-checkbox">
            <input
              type="checkbox"
              checked={hideEmpty}
              onChange={(event) => changeSettings({ hideEmpty: event.target.checked })}
            />
            {key('hideEmpty', 'subHideEmpty')}
          </label>
          {compact && groups.length > 0 && (
            <div className="qdb-group-visibility">
              {t('dbx.group.settings')}
              <button type="button" onClick={() => changeSettings({
                hidden: showAll ? [] : groups.map(({ key }) => key),
                ...(showAll && { hideEmpty: false }),
              })}>
                {t(showAll ? 'dbx.group.showAll' : 'dbx.group.hideAll')}
              </button>
            </div>
          )}
          <ul className="qdb-group-setting-list">
            {groups.map((group, index) => {
              const { key, label } = group;
              const visible = !isHidden(group);
              const status = compact && property.type === 'status'
                ? property.options?.find((option) => option.id === group.value) : undefined;
              const visibility = t('dbx.group.toggleVisibility', { name: label });
              return (
                <li key={key} data-group-key={key}
                  onDragOver={(event) => {
                    if (draggedGroup.current && !readOnly) event.preventDefault();
                  }}
                  onDrop={(event) => {
                    if (!draggedGroup.current || readOnly) return;
                    event.preventDefault();
                    move(groups.findIndex((entry) => entry.key === draggedGroup.current), index);
                    draggedGroup.current = null;
                  }}>
                  {compact && <div className="qdb-group-grip" draggable={!readOnly}
                    onDragStart={(event) => {
                      draggedGroup.current = key;
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('application/x-quilt-group', key);
                    }}
                    onDragEnd={() => { draggedGroup.current = null; }}>
                    <GripVertical size={15} aria-hidden="true" />
                  </div>}
                  <span title={label}>{status
                    ? <span className={`qdb-cell-chip qdb-group-status qdb-color-${status.color ?? 'gray'}`}>{label}</span>
                    : label}</span>
                  <button
                    type="button"
                    aria-label={visibility}
                    title={visibility}
                    aria-pressed={visible}
                    onClick={() => toggleVisibility(group)}
                  >
                    {visible ? (
                      <Eye size={15} aria-hidden="true" />
                    ) : (
                      <EyeOff size={15} aria-hidden="true" />
                    )}
                  </button>
                  {sort === 'manual' && (
                    <>
                      <button
                        type="button"
                        disabled={index === 0}
                        aria-label={t('dbx.group.moveUp', { name: label })}
                        onClick={() => move(index, index - 1)}
                      >
                        <ArrowUp size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={index >= groups.length - 1}
                        aria-label={t('dbx.group.moveDown', { name: label })}
                        onClick={() => move(index, index + 1)}
                      >
                        <ArrowDown size={14} aria-hidden="true" />
                      </button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          {compact && (
            <button type="button" className="qdb-remove-group" onClick={() => changeProperty('')}>
              <Trash2 size={15} aria-hidden="true" />{t('dbx.group.remove')}
            </button>
          )}
        </>
      )}
      {compact && <a className="qdb-group-help" target="_blank" rel="noreferrer"
        href={`https://www.notion.com/${locale === 'ko' ? 'ko/' : ''}help/boards#reorder-columns-&-cards`}>
        <CircleHelp size={15} aria-hidden="true" />{t('dbx.group.help')}
      </a>}
    </fieldset>
  );
}

export function DatabaseGroupSettings(props: Props) {
  return (
    <>
      <GroupAxis {...props} axis="group" />
      {props.view.type === 'board' && <GroupAxis {...props} axis="subgroup" />}
    </>
  );
}
