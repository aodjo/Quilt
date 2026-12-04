import type { DbProperty, DbView } from '../../lib/api';
import {
  DATABASE_CHART_TYPES,
  DATABASE_CHART_SORTS,
  DATABASE_CHART_DATE_BUCKETS,
  DATABASE_CHART_PALETTES,
  DATABASE_CHART_HEIGHTS,
  DATABASE_CHART_DONUT_LABELS,
  DATABASE_CHART_GRID_DIRECTIONS,
  type DbChartConfig,
} from '../../../../worker/src/lib/database-types';
import {
  chartAggregations,
  chartPropertyAllowed,
  defaultChartCategory,
} from '../../../../worker/src/lib/database-chart';
import { DATABASE_DATE_TYPES } from '../../../../worker/src/lib/database-date';
import { useI18n } from '../../i18n';

export function ChartSettings({
  chart,
  properties,
  readOnly,
  onChange,
}: {
  chart?: DbView['chart'];
  properties: DbProperty[];
  readOnly: boolean;
  onChange: (chart: DbChartConfig) => void;
}) {
  const { t } = useI18n();
  const kind = chart?.kind ?? 'vertical';
  const category =
    properties.find((property) => property.id === chart?.categoryProperty) ??
    defaultChartCategory(properties);
  const value = properties.find((property) => property.id === chart?.valueProperty);
  const aggregation = chart?.aggregation ?? (value ? chartAggregations(value)[0] : 'count');
  const sort = chart?.sort ?? 'labelAsc';
  const patch = (change: Partial<DbChartConfig>) => onChange({ ...chart, ...change });
  const toggle = (
    field:
      | 'omitZero'
      | 'cumulative'
      | 'showLabels'
      | 'showGrid'
      | 'showLegend'
      | 'showCategoryName'
      | 'showValueName'
      | 'smoothLine'
      | 'gradientArea'
      | 'showDonutTotal'
      | 'colorByValue',
    fallback: boolean,
  ) => (
    <label key={field} className="qdb-chart-toggle">
      <input
        type="checkbox"
        checked={chart?.[field] ?? fallback}
        disabled={readOnly}
        onChange={(event) => patch({ [field]: event.target.checked })}
      />
      {t(`dbx.chart.${field}`)}
    </label>
  );
  return (
    <>
      <label>
        {t('dbx.chart.kind')}
        <select
          aria-label={t('dbx.chart.kind')}
          value={kind}
          disabled={readOnly}
          onChange={(event) => patch({ kind: event.target.value as DbChartConfig['kind'] })}
        >
          {DATABASE_CHART_TYPES.map((entry) => (
            <option key={entry} value={entry}>
              {t(`dbx.chart.kind.${entry}`)}
            </option>
          ))}
        </select>
      </label>
      {kind !== 'number' && (
        <>
          <label>
            {t('dbx.chart.height')}
            <select
              aria-label={t('dbx.chart.height')}
              value={chart?.height ?? 'medium'}
              disabled={readOnly}
              onChange={(event) => patch({ height: event.target.value as DbChartConfig['height'] })}
            >
              {DATABASE_CHART_HEIGHTS.map((entry) => (
                <option key={entry} value={entry}>
                  {t(`dbx.chart.height.${entry}`)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('dbx.chart.category')}
            <select
              aria-label={t('dbx.chart.category')}
              value={chart?.categoryProperty ?? ''}
              disabled={readOnly}
              onChange={(event) => patch({ categoryProperty: event.target.value })}
            >
              <option value="">
                {t('dbx.automatic')}
                {category ? ` · ${category.name}` : ''}
              </option>
              {properties
                .filter((property) => chartPropertyAllowed(property, 'category'))
                .map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
            </select>
          </label>
          {category && DATABASE_DATE_TYPES.some((type) => type === category.type) && (
            <label>
              {t('dbx.chart.dateBucket')}
              <select
                aria-label={t('dbx.chart.dateBucket')}
                value={chart?.dateBucket ?? 'month'}
                disabled={readOnly}
                onChange={(event) =>
                  patch({ dateBucket: event.target.value as DbChartConfig['dateBucket'] })
                }
              >
                {DATABASE_CHART_DATE_BUCKETS.map((entry) => (
                  <option key={entry} value={entry}>
                    {t(`dbx.timeline.scale.${entry}`)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            {t('dbx.chart.sort')}
            <select
              aria-label={t('dbx.chart.sort')}
              value={sort}
              disabled={readOnly}
              onChange={(event) => patch({ sort: event.target.value as DbChartConfig['sort'] })}
            >
              {DATABASE_CHART_SORTS.map((entry) => (
                <option key={entry} value={entry}>
                  {t(`dbx.chart.sort.${entry}`)}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      <label>
        {t('dbx.chart.value')}
        <select
          aria-label={t('dbx.chart.value')}
          value={chart?.valueProperty ?? ''}
          disabled={readOnly}
          onChange={(event) => {
            const valueProperty = event.target.value;
            const property = properties.find((entry) => entry.id === valueProperty);
            const operations = chartAggregations(property);
            patch({
              valueProperty,
              aggregation: operations.includes(aggregation ?? 'count')
                ? aggregation
                : operations[0],
            });
          }}
        >
          <option value="">{t('dbx.chart.aggregate.count')}</option>
          {properties
            .filter((property) => chartPropertyAllowed(property, 'value'))
            .map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
        </select>
      </label>
      {value && (
        <label>
          {t('dbx.chart.aggregation')}
          <select
            aria-label={t('dbx.chart.aggregation')}
            value={aggregation}
            disabled={readOnly}
            onChange={(event) =>
              patch({ aggregation: event.target.value as DbChartConfig['aggregation'] })
            }
          >
            {chartAggregations(value).map((entry) => (
              <option key={entry} value={entry}>
                {t(`dbx.chart.aggregate.${entry}`)}
              </option>
            ))}
          </select>
        </label>
      )}
      {kind !== 'number' && kind !== 'donut' && (
        <label>
          {t('dbx.chart.series')}
          <select
            aria-label={t('dbx.chart.series')}
            value={chart?.seriesProperty ?? ''}
            disabled={readOnly}
            onChange={(event) => patch({ seriesProperty: event.target.value })}
          >
            <option value="">{t('dbx.chart.noSeries')}</option>
            {properties
              .filter((property) => chartPropertyAllowed(property, 'series'))
              .map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
          </select>
        </label>
      )}
      {kind !== 'number' && toggle('omitZero', false)}
      {kind !== 'number' &&
        kind !== 'donut' &&
        sort === 'labelAsc' &&
        (aggregation === 'count' || aggregation === 'sum') &&
        toggle('cumulative', false)}
      {kind !== 'number' && (
        <>
          <label>
            {t('dbx.chart.palette')}
            <select
              aria-label={t('dbx.chart.palette')}
              value={chart?.palette ?? 'colorful'}
              disabled={readOnly}
              onChange={(event) =>
                patch({ palette: event.target.value as DbChartConfig['palette'] })
              }
            >
              {DATABASE_CHART_PALETTES.map((entry) => (
                <option key={entry} value={entry}>
                  {t(`dbx.chart.palette.${entry}`)}
                </option>
              ))}
            </select>
          </label>
          {kind !== 'line' &&
            chart?.palette &&
            chart.palette !== 'colorful' &&
            toggle('colorByValue', false)}
          {kind === 'donut' ? (
            <>
              <label>
                {t('dbx.chart.donutLabels')}
                <select
                  aria-label={t('dbx.chart.donutLabels')}
                  value={chart?.donutLabels ?? (chart?.showLabels ? 'value' : 'none')}
                  disabled={readOnly}
                  onChange={(event) =>
                    patch({ donutLabels: event.target.value as DbChartConfig['donutLabels'] })
                  }
                >
                  {DATABASE_CHART_DONUT_LABELS.map((entry) => (
                    <option key={entry} value={entry}>
                      {t(`dbx.chart.donutLabels.${entry}`)}
                    </option>
                  ))}
                </select>
              </label>
              {toggle('showDonutTotal', true)}
            </>
          ) : (
            <>
              {toggle('showLabels', false)}
              {toggle('showGrid', true)}
              {(chart?.showGrid ?? true) && (
                <label>
                  {t('dbx.chart.gridDirection')}
                  <select
                    aria-label={t('dbx.chart.gridDirection')}
                    value={chart?.gridDirection ?? 'value'}
                    disabled={readOnly}
                    onChange={(event) =>
                      patch({ gridDirection: event.target.value as DbChartConfig['gridDirection'] })
                    }
                  >
                    {DATABASE_CHART_GRID_DIRECTIONS.map((entry) => (
                      <option key={entry} value={entry}>
                        {t(`dbx.chart.gridDirection.${entry}`)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {toggle('showCategoryName', false)}
              {toggle('showValueName', false)}
              {kind === 'line' && toggle('smoothLine', false)}
              {kind === 'line' && toggle('gradientArea', false)}
            </>
          )}
          {toggle('showLegend', true)}
        </>
      )}
    </>
  );
}
