import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Download, ListFilter } from 'lucide-react';
import type { DbData, DbMutation, DbRow, DbView } from '../../lib/api';
import type { DbChartSlice } from '../../../../worker/src/lib/database-types';
import { chartDateBucket } from '../../../../worker/src/lib/database-chart';
import { buildDatabaseChart } from '../../lib/databaseChart';
import { viewProperties } from '../../lib/databaseView';
import {
  chartColor,
  drawDatabaseChart,
  type ChartHit,
  type ChartTarget,
  type DrawOptions,
} from '../../lib/databaseChartCanvas';
import { useI18n } from '../../i18n';
import { ChartExportDialog } from './ChartExportDialog';
import { ChartDrilldown, type LinkedDestination } from './ChartDrilldown';
import { ChartGroupsDialog, type ChartGroupAxis } from './ChartGroupsDialog';
import './database-chart.css';

interface Props {
  data: DbData;
  view: DbView;
  rows: DbRow[];
  query?: string;
  rowTitle: (row: DbRow) => string;
  onOpenRow?: (row: DbRow) => void;
  onSetGroupVisibility?: (change: ChartGroupVisibilityChange) => void;
  onSaveDrilldown?: (id: string, slice: DbChartSlice) => Promise<void>;
  destinations?: LinkedDestination[];
  onSaveDrilldownToPage?: (id: string, pageId: string, slice: DbChartSlice) => Promise<void>;
}

export type ChartGroupVisibilityChange = Omit<
  Extract<DbMutation, { type: 'view.chart.group.visibility' }>,
  'id' | 'type'
>;
const DEFAULTS: NonNullable<DbView['chart']> = {};
const METRIC = { bucket: '@metric', series: '@metric' };
const PLOT_HEIGHT = { small: 230, medium: 370, large: 475, extraLarge: 600 };

export function DatabaseChart({
  data,
  view,
  rows,
  query = '',
  rowTitle,
  onOpenRow,
  onSetGroupVisibility,
  onSaveDrilldown,
  destinations,
  onSaveDrilldownToPage,
}: Props) {
  const { t, locale } = useI18n();
  const config = view.chart ?? DEFAULTS;
  const chart = useMemo(
    () =>
      buildDatabaseChart(data, rows, config, {
        locale,
        empty: t('dbx.chart.empty'),
        all: t('dbx.chart.all'),
        yes: t('dbx.chart.yes'),
        no: t('dbx.chart.no'),
      }),
    [data, rows, config, locale, t],
  );
  const [hidden, setHidden] = useState<string[]>([]);
  const [target, setTarget] = useState<ChartTarget>();
  const [exportOpen, setExportOpen] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [hover, setHover] = useState<{ target: ChartTarget; x: number; y: number }>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const hits = useRef<ChartHit[]>([]);
  const donut = chart.kind === 'donut';
  const buckets = useMemo(
    () => chart.buckets.filter((bucket) => !donut || !hidden.includes(bucket.key)),
    [chart.buckets, donut, hidden],
  );
  const series = useMemo(
    () => chart.seriesGroups.filter((group) => donut || !hidden.includes(group.key)),
    [chart.seriesGroups, donut, hidden],
  );
  const groupColors = useMemo(() => {
    const source = !donut && chart.series ? chart.seriesGroups : chart.buckets;
    return new Map(source.map((entry, index) => [entry.key, chartColor(config.palette, index)]));
  }, [chart.buckets, chart.series, chart.seriesGroups, config.palette, donut]);
  const formatter = useMemo(() => {
    const format = chart.calculation.startsWith('count') ? undefined : chart.value?.numberFormat;
    return new Intl.NumberFormat(
      locale,
      format === 'percent'
        ? { style: 'percent', maximumFractionDigits: 2 }
        : format === 'currency'
          ? {
              style: 'currency',
              currency: locale === 'ko' ? 'KRW' : 'USD',
              maximumFractionDigits: 2,
            }
          : { maximumFractionDigits: 2 },
    );
  }, [locale, chart.value?.numberFormat, chart.calculation]);
  const percentage = useMemo(
    () => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format,
    [locale],
  );

  const valueName = `${t(`dbx.chart.aggregate.${chart.calculation}`)}${chart.value ? ` · ${chart.value.name}` : ''}`;
  const negativeDonut =
    donut &&
    buckets.some((bucket) => [...bucket.points.values()].some((point) => (point.value ?? 0) < 0));
  const showPlot =
    !negativeDonut &&
    buckets.length > 0 &&
    series.length > 0 &&
    buckets.some((bucket) =>
      series.some((group) => {
        const value = bucket.points.get(group.key)?.value;
        return donut ? (value ?? 0) > 0 : value != null;
      }),
    );
  const plotOptions = useMemo<DrawOptions | undefined>(() => {
    if (chart.kind === 'number' || !showPlot) return undefined;
    return {
      kind: chart.kind,
      buckets,
      series,
      format: formatter.format,
      color: (key) => groupColors.get(key) ?? chartColor(config.palette, 0),
      grid: config.showGrid ?? true,
      gridDirection: config.gridDirection,
      labels: !!config.showLabels,
      colorBySeries: !!chart.series,
      categoryTitle: config.showCategoryName ? chart.category?.name : undefined,
      valueTitle: config.showValueName ? valueName : undefined,
      smoothLine: config.smoothLine,
      gradientArea: config.gradientArea,
      donutLabels: config.donutLabels,
      showDonutTotal: config.showDonutTotal,
      colorByValue: !!config.colorByValue && !!config.palette && config.palette !== 'colorful',
      percentage,
    };
  }, [
    buckets,
    chart.category?.name,
    chart.kind,
    chart.series,
    config,
    formatter,
    groupColors,
    percentage,
    series,
    showPlot,
    valueName,
  ]);
  const height = config.height ?? 'medium';
  const plotHeight =
    chart.kind === 'horizontal'
      ? Math.max(PLOT_HEIGHT[height], buckets.length * 31 + 62)
      : PLOT_HEIGHT[height];
  useEffect(() => {
    const el = canvas.current;
    if (!el || !plotOptions) return;
    const redraw = () => {
      hits.current = drawDatabaseChart(el, plotOptions).reverse();
    };
    const resize = new ResizeObserver(redraw);
    resize.observe(el);
    const theme = new MutationObserver(redraw);
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
    const wrapper = el.closest('[data-theme]');
    if (wrapper && wrapper !== document.documentElement)
      theme.observe(wrapper, { attributes: true, attributeFilter: ['data-theme'] });
    redraw();
    return () => {
      resize.disconnect();
      theme.disconnect();
      hits.current = [];
    };
  }, [plotOptions]);

  const lookup = (selection: ChartTarget | undefined, includeRows = true) => {
    if (!selection) return undefined;
    if (selection.bucket === METRIC.bucket)
      return {
        name: valueName,
        value: chart.metric,
        rows: chart.metricRows,
        categoryKeys: [],
      };
    const at = chart.buckets.findIndex((bucket) => bucket.key === selection.bucket);
    const bucket = chart.buckets[at];
    const group = chart.seriesGroups.find((entry) => entry.key === selection.series);
    const point = bucket?.points.get(selection.series);
    if (!bucket || !group || !point) return undefined;
    const preceding = includeRows && chart.cumulative ? chart.buckets.slice(0, at + 1) : undefined;
    return {
      name: chart.series ? `${bucket.label} · ${group.label}` : bucket.label,
      value: point.value,
      rows: preceding
        ? [
            ...new Map(
              preceding.flatMap((entry) =>
                (entry.points.get(selection.series)?.rows ?? []).map(
                  (row) => [row.id, row] as const,
                ),
              ),
            ).values(),
          ]
        : point.rows,
      categoryKeys: preceding?.map((entry) => entry.key) ?? [bucket.key],
    };
  };
  const selected = lookup(target);
  const slice: DbChartSlice | undefined = selected &&
    target && {
      ...(chart.category && {
        category: {
          propertyId: chart.category.id,
          dateBucket: chartDateBucket(chart.category, config.dateBucket),
          keys: selected.categoryKeys,
        },
      }),
      ...(chart.series && { series: { propertyId: chart.series.id, keys: [target.series] } }),
      ...(chart.value && {
        measure: { propertyId: chart.value.id, aggregation: chart.calculation },
      }),
      ...(query.trim() && { search: query }),
    };
  const hovered = lookup(hover?.target, false);
  const mark = (event: MouseEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const target = hits.current.find((item) => item.contains(x, y));
    return { target, x, y, width: rect.width };
  };
  const legend = donut ? chart.buckets : chart.series ? chart.seriesGroups : [];
  const groupAxes: ChartGroupAxis[] = [];
  if (chart.category)
    groupAxes.push({
      axis: 'category',
      property: chart.category,
      choices: chart.categoryChoices,
      hidden: chart.hiddenCategories,
    });
  if (chart.series)
    groupAxes.push({
      axis: 'series',
      property: chart.series,
      choices: chart.seriesChoices,
      hidden: chart.hiddenSeries,
    });

  return (
    <section className="qdb-chart" aria-label={t('dbx.layout.chart')} data-chart-kind={chart.kind}>
      <header className="qdb-chart-caption">
        <strong>{valueName}</strong>
        {chart.category && <span>{chart.category.name}</span>}
        <div className="qdb-chart-actions">
          {!!groupAxes.length && onSetGroupVisibility && (
            <button type="button" onClick={() => setGroupsOpen(true)}>
              <ListFilter size={15} aria-hidden="true" />
              {t('dbx.chart.manageGroups')}
            </button>
          )}
          {(showPlot || chart.kind === 'number') && (
            <button type="button" onClick={() => setExportOpen(true)}>
              <Download size={15} aria-hidden="true" />
              {t('dbx.chart.export')}
            </button>
          )}
        </div>
      </header>
      {chart.kind === 'number' ? (
        <button
          type="button"
          className="qdb-chart-metric"
          disabled={!rows.length}
          onClick={() => setTarget(METRIC)}
        >
          {chart.metric == null ? '—' : formatter.format(chart.metric)}
        </button>
      ) : (
        <>
          {showPlot ? (
            <div
              className="qdb-chart-scroll"
              style={{ maxHeight: Math.max(480, PLOT_HEIGHT[height]) }}
            >
              <div
                className="qdb-chart-plot"
                style={{
                  height: config.height || chart.kind === 'horizontal' ? plotHeight : undefined,
                }}
              >
                <canvas
                  ref={canvas}
                  aria-hidden="true"
                  onMouseMove={(event) => {
                    const { target: hit, x, y, width } = mark(event);
                    setHover(
                      hit
                        ? {
                            target: hit,
                            x: Math.max(4, Math.min(width - 170, x + 12)),
                            y: Math.max(0, y - 43),
                          }
                        : undefined,
                    );
                  }}
                  onMouseLeave={() => setHover(undefined)}
                  onClick={(event) => {
                    const { target: hit } = mark(event);
                    if (hit) setTarget({ bucket: hit.bucket, series: hit.series });
                  }}
                />
                {hover && hovered && (
                  <div
                    className="qdb-chart-tooltip"
                    aria-hidden="true"
                    style={{ left: hover.x, top: hover.y }}
                  >
                    {hovered.name}{' '}
                    <strong>{hovered.value == null ? '—' : formatter.format(hovered.value)}</strong>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <p className="qdb-chart-empty" role={negativeDonut ? 'status' : undefined}>
              {t(negativeDonut ? 'dbx.chart.negativeDonut' : 'dbx.chart.noValues')}
            </p>
          )}
          {(config.showLegend ?? true) && legend.length > 0 && (
            <div className="qdb-chart-legend" aria-label={t('dbx.chart.legend')}>
              {legend.map((entry) => (
                <button
                  key={entry.key}
                  type="button"
                  aria-pressed={!hidden.includes(entry.key)}
                  onClick={() =>
                    setHidden((current) =>
                      current.includes(entry.key)
                        ? current.filter((key) => key !== entry.key)
                        : [...current, entry.key],
                    )
                  }
                >
                  <span style={{ background: groupColors.get(entry.key) }} aria-hidden="true" />
                  {entry.label}
                </button>
              ))}
            </div>
          )}
          {chart.omitted > 0 && (
            <p className="qdb-chart-note">{t('dbx.chart.limit', { count: chart.omitted })}</p>
          )}
          {buckets.length > 0 && series.length > 0 && (
            <details className="qdb-chart-data">
              <summary>{t('dbx.chart.data')}</summary>
              <div>
                <table>
                  <thead>
                    <tr>
                      <th scope="col">{chart.category?.name ?? t('dbx.chart.category')}</th>
                      {series.map((entry) => (
                        <th key={entry.key} scope="col">
                          {chart.series ? entry.label : valueName}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {buckets.map((bucket) => (
                      <tr key={bucket.key} data-chart-category={bucket.label}>
                        <th scope="row">{bucket.label}</th>
                        {series.map((entry) => {
                          const value = bucket.points.get(entry.key)?.value;
                          return (
                            <td key={entry.key}>
                              {value == null ? (
                                '—'
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setTarget({ bucket: bucket.key, series: entry.key })
                                  }
                                >
                                  {formatter.format(value)}
                                </button>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </>
      )}
      {target && selected && (
        <ChartDrilldown
          key={`${target.bucket}:${target.series}`}
          data={data}
          name={selected.name}
          rows={selected.rows}
          columns={viewProperties(data, view)}
          rowTitle={rowTitle}
          onOpenRow={onOpenRow}
          onSave={onSaveDrilldown && slice ? (id) => onSaveDrilldown(id, slice) : undefined}
          destinations={destinations}
          onSaveToPage={
            onSaveDrilldownToPage && slice
              ? (id, pageId) => onSaveDrilldownToPage(id, pageId, slice)
              : undefined
          }
          onClose={() => setTarget(undefined)}
        />
      )}
      {groupsOpen && !!groupAxes.length && onSetGroupVisibility && (
        <ChartGroupsDialog
          axes={groupAxes}
          onToggle={(entry, key, hidden) => {
            if (entry.axis === 'series' || donut)
              setHidden((current) => current.filter((item) => item !== key));
            onSetGroupVisibility({
              axis: entry.axis,
              propertyId: entry.property.id,
              dateBucket: chartDateBucket(entry.property, config.dateBucket),
              key,
              hidden,
            });
          }}
          onClose={() => setGroupsOpen(false)}
        />
      )}
      {exportOpen && (
        <ChartExportDialog
          chart={{
            caption: valueName,
            category: chart.category?.name,
            value: chart.metric == null ? '—' : formatter.format(chart.metric),
            height: plotHeight,
            plot: plotOptions,
            legend:
              (config.showLegend ?? true)
                ? legend
                    .filter((entry) => !hidden.includes(entry.key))
                    .map((entry) => ({
                      label: entry.label,
                      color: groupColors.get(entry.key) ?? chartColor(config.palette, 0),
                    }))
                : [],
          }}
          name={view.name}
          onClose={() => setExportOpen(false)}
        />
      )}
    </section>
  );
}
