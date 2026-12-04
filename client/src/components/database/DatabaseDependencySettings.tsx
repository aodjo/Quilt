import type {
  DbDependencySettings,
  DbProperty,
  DbView,
} from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';

const modes = ['overlap', 'preserve', 'none'] as const;

export function DatabaseDependencySettings({
  config,
  view,
  properties,
  disabled,
  onChange,
}: {
  config: DbDependencySettings | null;
  view: DbView;
  properties: DbProperty[];
  disabled: boolean;
  onChange: (config: DbDependencySettings | null) => void;
}) {
  const { t } = useI18n();
  const dates = properties.filter(({ type }) => type === 'date');
  const defaultConfig = () => {
    const start = dates.find(({ id }) => id === view.dateProperty) ?? dates[0];
    const end = start && dates.find(({ id }) => id !== start.id && id === view.timelineEndProperty);
    const defaults: DbDependencySettings = {
      mode: start ? 'overlap' : 'none',
      avoidWeekends: false,
      ...(start && { startPropertyId: start.id }),
      ...(end && { endPropertyId: end.id }),
    };
    return defaults;
  };
  return (
    <>
      <label className="qdb-settings-checkbox">
        <input
          type="checkbox"
          checked={!!config}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked ? defaultConfig() : null)}
        />
        {t('dbx.dependencies.enable')}
      </label>
      {config && (
        <>
          <label>
            {t('dbx.dependencies.mode')}
            <select
              aria-label={t('dbx.dependencies.mode')}
              value={config.mode}
              disabled={disabled}
              onChange={(event) => {
                const mode = modes.find((entry) => entry === event.target.value);
                if (mode) onChange({ ...config, mode });
              }}
            >
              {modes.map((mode) => (
                <option key={mode} value={mode}>
                  {t(`dbx.dependencies.mode.${mode}`)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('dbx.dependencies.start')}
            <select
              aria-label={t('dbx.dependencies.start')}
              value={config.startPropertyId ?? ''}
              disabled={disabled}
              onChange={(event) => {
                const startPropertyId = event.target.value || undefined;
                const endPropertyId =
                  !startPropertyId || startPropertyId === config.endPropertyId
                    ? undefined
                    : config.endPropertyId;
                onChange({ ...config, startPropertyId, endPropertyId });
              }}
            >
              <option value="">{t('dbx.dependencies.noDate')}</option>
              {dates.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('dbx.dependencies.end')}
            <select
              aria-label={t('dbx.dependencies.end')}
              value={config.endPropertyId ?? ''}
              disabled={disabled || !config.startPropertyId}
              onChange={(event) =>
                onChange({ ...config, endPropertyId: event.target.value || undefined })
              }
            >
              <option value="">{t('dbx.dependencies.useRange')}</option>
              {dates
                .filter(({ id }) => id !== config.startPropertyId)
                .map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
            </select>
          </label>
          <label className="qdb-settings-checkbox">
            <input
              type="checkbox"
              checked={config.avoidWeekends}
              disabled={disabled || config.mode === 'none' || !config.startPropertyId}
              onChange={(event) => onChange({ ...config, avoidWeekends: event.target.checked })}
            />
            {t('dbx.dependencies.avoidWeekends')}
          </label>
        </>
      )}
    </>
  );
}
