import { ArrowDown, ArrowUp, Eye, EyeOff } from 'lucide-react';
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
  const groups = property && !invalidRange
    ? groupBuckets(data, data.rows, property, settings, {
        label: (value, member) => databaseGroupLabel(data, property, value, t, locale, member),
        includeEmptyValues: true,
        defaultSort,
        locale,
        multiMode: databaseGroupMultiMode(view.type, property),
      })
    : [];
  const hidden = new Set(settings?.hidden);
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
  const move = (index: number, direction: -1 | 1) => {
    const order = groups.map(({ key }) => key);
    const [key] = order.splice(index, 1);
    order.splice(index + direction, 0, key);
    changeSettings({ order });
  };
  const key = (normal: string, sub: string) => t(`dbx.group.${subgroup ? sub : normal}`);
  const propertyLabel = key('property', 'subProperty');
  const sortLabel = key('sort', 'subSort');
  const modeLabel = dateRange ? t('dbx.group.dateBy') : key('mode', 'subMode');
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
                        ? 'dbx.group.mode.statusOption'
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
              checked={settings?.hideEmpty ?? defaultHideEmpty}
              onChange={(event) => changeSettings({ hideEmpty: event.target.checked })}
            />
            {key('hideEmpty', 'subHideEmpty')}
          </label>
          <ul className="qdb-group-setting-list">
            {groups.map(({ key, label }, index) => {
              const visible = !hidden.has(key);
              const visibility = t('dbx.group.toggleVisibility', { name: label });
              return (
                <li key={key} data-group-key={key}>
                  <span title={label}>{label}</span>
                  <button
                    type="button"
                    aria-label={visibility}
                    title={visibility}
                    aria-pressed={visible}
                    onClick={() =>
                      changeSettings({
                        hidden: visible
                          ? [...hidden, key]
                          : [...hidden].filter((entry) => entry !== key),
                      })
                    }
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
                        onClick={() => move(index, -1)}
                      >
                        <ArrowUp size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={index >= groups.length - 1}
                        aria-label={t('dbx.group.moveDown', { name: label })}
                        onClick={() => move(index, 1)}
                      >
                        <ArrowDown size={14} aria-hidden="true" />
                      </button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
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
