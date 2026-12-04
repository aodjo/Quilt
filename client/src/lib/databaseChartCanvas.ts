import type { DbChartConfig } from '../../../worker/src/lib/database-types';
import type { ChartBucket, ChartGroup } from './databaseChart';
import {
  canvasChartPainter,
  fitChartText,
  type ChartPainter,
  type ChartTextStyle,
} from './databaseChartPaint';

export interface ChartTarget {
  bucket: string;
  series: string;
}
export interface ChartHit extends ChartTarget {
  contains: (x: number, y: number) => boolean;
}

const COLORS = [
  '#3981d9',
  '#00a087',
  '#ac63d9',
  '#dc773a',
  '#d84b74',
  '#819632',
  '#2495ad',
  '#7869d4',
];
const PALETTES: Record<NonNullable<DbChartConfig['palette']>, string[]> = {
  colorful: COLORS,
  blue: ['#2476ca', '#519fea', '#6b72d1', '#2c9bb5', '#8499d4'],
  teal: ['#078777', '#4aaa98', '#5b9a66', '#3d9cb7', '#6f9fa2'],
  violet: ['#8654c6', '#ae74d1', '#6869ce', '#b96ca5', '#9485af'],
  orange: ['#c86330', '#df9150', '#ba7935', '#d26167', '#c19148'],
};
export function chartColor(palette: DbChartConfig['palette'], index: number) {
  const colors = PALETTES[palette ?? 'colorful'];
  return colors[index % colors.length];
}

export interface DrawOptions {
  kind: 'vertical' | 'horizontal' | 'line' | 'donut';
  buckets: ChartBucket[];
  series: ChartGroup[];
  color: (id: string) => string;
  format: (amount: number) => string;
  grid: boolean;
  gridDirection?: DbChartConfig['gridDirection'];
  labels: boolean;
  colorBySeries: boolean;
  categoryTitle?: string;
  valueTitle?: string;
  smoothLine?: boolean;
  gradientArea?: boolean;
  donutLabels?: DbChartConfig['donutLabels'];
  showDonutTotal?: boolean;
  colorByValue?: boolean;
  percentage: (amount: number) => string;
}

export interface ChartInk {
  muted: string;
  primary: string;
  border: string;
}

export function drawDatabaseChart(canvas: HTMLCanvasElement, options: DrawOptions) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return [];
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const context = canvas.getContext('2d');
  if (!context) return [];
  context.scale(ratio, ratio);
  const computed = getComputedStyle(canvas);
  return paintDatabaseChart(
    canvasChartPainter(context),
    width,
    height,
    {
      muted: computed.getPropertyValue('--text-secondary').trim(),
      primary: computed.getPropertyValue('--text-primary').trim(),
      border: computed.getPropertyValue('--border-color').trim(),
    },
    options,
  );
}

function ringPath(
  cx: number,
  cy: number,
  outer: number,
  inner: number,
  start: number,
  end: number,
) {
  const coordinates = (radius: number, angle: number) =>
    `${cx + Math.cos(angle) * radius} ${cy + Math.sin(angle) * radius}`;
  const middle = (start + end) / 2;
  return [
    `M ${coordinates(outer, start)}`,
    `A ${outer} ${outer} 0 0 1 ${coordinates(outer, middle)}`,
    `A ${outer} ${outer} 0 0 1 ${coordinates(outer, end)}`,
    `L ${coordinates(inner, end)}`,
    `A ${inner} ${inner} 0 0 0 ${coordinates(inner, middle)}`,
    `A ${inner} ${inner} 0 0 0 ${coordinates(inner, start)} Z`,
  ].join(' ');
}

export function paintDatabaseChart(
  painter: ChartPainter,
  width: number,
  height: number,
  { muted, primary, border }: ChartInk,
  {
    kind,
    buckets,
    series,
    color,
    format,
    grid,
    gridDirection = 'value',
    labels,
    colorBySeries,
    categoryTitle,
    valueTitle,
    smoothLine,
    gradientArea,
    donutLabels = labels ? 'value' : 'none',
    showDonutTotal = true,
    colorByValue,
    percentage,
  }: DrawOptions,
) {
  const hits: ChartHit[] = [];
  let minimum = Infinity;
  let maximum = -Infinity;
  if (colorByValue && kind !== 'line') {
    for (const bucket of buckets) {
      for (const group of series) {
        const value = bucket.points.get(group.key)?.value;
        if (value == null) continue;
        minimum = Math.min(value, minimum);
        maximum = Math.max(value, maximum);
      }
    }
  }
  const shapeColor = (key: string, value: number) => {
    const base = color(key);
    if (minimum >= maximum) return base;
    const scale = Math.max(Math.abs(minimum), Math.abs(maximum));
    const shade = ((value / scale - minimum / scale) / (maximum / scale - minimum / scale)) * 0.32;
    const rgb = Number.parseInt(base.slice(1), 16);
    const channels = [16, 8, 0].map((shift) => Math.round(((rgb >> shift) & 255) * (1 - shade)));
    return `rgb(${channels.join(' ')})`;
  };
  const text = (
    label: string,
    x: number,
    y: number,
    align: ChartTextStyle['align'],
    max?: number,
    appearance: Partial<ChartTextStyle> = {},
  ) => {
    if (max !== undefined && max <= 0) return;
    const style = { color: muted, align, ...appearance };
    painter.text(max === undefined ? label : fitChartText(painter, label, style, max), x, y, style);
  };
  const line = (x1: number, y1: number, x2: number, y2: number, stroke: string) => {
    painter.path(`M ${x1} ${y1} L ${x2} ${y2}`, { stroke });
  };
  if (kind === 'donut') {
    const cx = width / 2;
    const cy = height / 2;
    const radius = Math.max(0, Math.min(width, height) / 2 - 28);
    const inner = radius * 0.64;
    const parts = buckets.map((bucket) => bucket.points.get(series[0]?.key)?.value ?? 0);
    const total = parts.reduce((sum, amount) => sum + amount, 0);
    if (total <= 0 || !Number.isFinite(total) || radius <= 0) return hits;
    let angle = -Math.PI / 2;
    for (const [index, bucket] of buckets.entries()) {
      const part = parts[index];
      if (part <= 0) continue;
      const start = angle;
      angle += (part / total) * 2 * Math.PI;
      const end = angle;
      painter.path(ringPath(cx, cy, radius, inner, start, end), {
        fill: shapeColor(bucket.key, part),
      });
      hits.push({
        bucket: bucket.key,
        series: series[0].key,
        contains(x, y) {
          const distance = Math.hypot(x - cx, y - cy);
          if (distance < inner || distance > radius) return false;
          let direction = Math.atan2(y - cy, x - cx);
          if (direction < -Math.PI / 2) direction += 2 * Math.PI;
          return direction >= start && direction <= end;
        },
      });
      if (donutLabels !== 'none' && part / total > 0.06) {
        const mid = (start + end) / 2;
        const offset = (inner + radius) / 2;
        text(
          donutLabels === 'percentage'
            ? percentage(part / total)
            : donutLabels === 'category'
              ? bucket.label
              : format(part),
          cx + Math.cos(mid) * offset,
          cy + Math.sin(mid) * offset + 4,
          'center',
          65,
          { color: 'white' },
        );
      }
    }
    if (showDonutTotal)
      text(format(total), cx, cy + 8, 'center', inner * 1.8, {
        color: primary,
        weight: 600,
        size: 24,
      });
    return hits;
  }

  const horizontal = kind === 'horizontal';
  const xTitle = horizontal ? valueTitle : categoryTitle;
  const yTitle = horizontal ? categoryTitle : valueTitle;
  const left =
    (horizontal ? Math.min(120, width * 0.29) : Math.min(73, width * 0.23)) + (yTitle ? 21 : 0);
  const top = 26;
  const right = Math.max(left + 1, width - 22);
  const bottom = Math.max(top + 1, height - (xTitle ? 53 : 36));
  const plotWidth = right - left;
  const plotHeight = bottom - top;
  let low = 0;
  let high = 0;
  for (const bucket of buckets) {
    const numbers = series.flatMap(({ key }) => {
      const value = bucket.points.get(key)?.value;
      return value == null ? [] : [value];
    });
    if (kind === 'line') {
      low = Math.min(low, ...numbers);
      high = Math.max(high, ...numbers);
    } else {
      low = Math.min(
        low,
        numbers.filter((value) => value < 0).reduce((a, b) => a + b, 0),
      );
      high = Math.max(
        high,
        numbers.filter((value) => value > 0).reduce((a, b) => a + b, 0),
      );
    }
  }
  if (!Number.isFinite(low) || !Number.isFinite(high)) return hits;
  if (!high && !low) high = 1;
  const magnitude = Math.max(Math.abs(low), Math.abs(high));
  const range = high / magnitude - low / magnitude;
  const position = (amount: number) => (amount / magnitude - low / magnitude) / range;
  const numeric = (amount: number) =>
    horizontal ? left + plotWidth * position(amount) : bottom - plotHeight * position(amount);
  const step = (horizontal ? plotHeight : plotWidth) / Math.max(1, buckets.length);
  const center = (index: number) => (horizontal ? top : left) + (index + 0.5) * step;
  const tickCount = horizontal && width < 480 ? 3 : 4;
  const showValueGrid = grid && gridDirection !== 'category';
  const showCategoryGrid = grid && gridDirection !== 'value';
  for (let index = 0; index <= tickCount; index++) {
    const fraction = index / tickCount;
    const amount = ((low / magnitude) * (1 - fraction) + (high / magnitude) * fraction) * magnitude;
    const coordinate = numeric(amount);
    if (horizontal) {
      if (showValueGrid) line(coordinate, top, coordinate, bottom, border);
      text(format(amount), coordinate, bottom + 19, 'center', 55);
    } else {
      if (showValueGrid) line(left, coordinate, right, coordinate, border);
      text(format(amount), left - 8, coordinate + 4, 'right', left - (yTitle ? 30 : 9));
    }
  }
  if (horizontal) line(numeric(0), top, numeric(0), bottom, muted);
  else line(left, numeric(0), right, numeric(0), muted);
  if (xTitle) text(xTitle, (left + right) / 2, height - 10, 'center', plotWidth, { weight: 600 });
  if (yTitle)
    text(yTitle, 17, (top + bottom) / 2, 'center', plotHeight, { weight: 600, rotate: -90 });

  const labelStride = horizontal ? 1 : Math.max(1, Math.ceil(72 / step));
  for (const [index, bucket] of buckets.entries()) {
    if (index % labelStride) continue;
    if (showCategoryGrid) {
      const coordinate = center(index);
      if (horizontal) line(left, coordinate, right, coordinate, border);
      else line(coordinate, top, coordinate, bottom, border);
    }
    if (horizontal)
      text(bucket.label, left - 8, center(index) + 4, 'right', left - (yTitle ? 33 : 12));
    else
      text(
        bucket.label,
        center(index),
        bottom + 20,
        'center',
        Math.min(160, step * labelStride - 6),
      );
  }

  if (kind === 'line') {
    for (const group of series) {
      const stroke = color(group.key);
      const paths: { x: number; y: number; value: number }[][] = [];
      let points: (typeof paths)[number] = [];
      for (const [index, bucket] of buckets.entries()) {
        const value = bucket.points.get(group.key)?.value;
        if (value == null) {
          if (points.length) paths.push(points);
          points = [];
          continue;
        }
        const x = center(index);
        const y = numeric(value);
        points.push({ x, y, value });
        hits.push({
          bucket: bucket.key,
          series: group.key,
          contains: (px, py) => Math.hypot(px - x, py - y) < 9,
        });
      }
      if (points.length) paths.push(points);
      for (const path of paths) {
        const [first] = path;
        const last = path[path.length - 1];
        let d = `M ${first.x} ${first.y}`;
        for (let index = 1; index < path.length; index++) {
          const { x, y } = path[index];
          const previous = path[index - 1];
          const middle = (x + previous.x) / 2;
          d += smoothLine ? ` C ${middle} ${previous.y} ${middle} ${y} ${x} ${y}` : ` L ${x} ${y}`;
        }
        if (gradientArea && path.length > 1) {
          const baseline = numeric(0);
          painter.path(`${d} L ${last.x} ${baseline} L ${first.x} ${baseline} Z`, {
            fill: { color: stroke, top, bottom },
          });
        }
        if (path.length > 1) painter.path(d, { stroke, lineWidth: 2 });
        for (const { x, y, value } of path) {
          painter.circle(x, y, 3.5, stroke);
          if (labels) text(format(value), x, y - 9, 'center', 68, { color: stroke });
        }
      }
    }
    return hits;
  }

  const thickness = Math.max(1, Math.min(46, step * 0.62));
  for (const [index, bucket] of buckets.entries()) {
    let positive = 0;
    let negative = 0;
    for (const group of series) {
      const value = bucket.points.get(group.key)?.value;
      if (!value) continue;
      const start = value < 0 ? negative : positive;
      const end = start + value;
      if (value < 0) negative = end;
      else positive = end;
      const a = numeric(start);
      const b = numeric(end);
      const length = Math.max(1, Math.abs(b - a));
      const category = center(index);
      const x = horizontal ? Math.min(a, b) : category - thickness / 2;
      const y = horizontal ? category - thickness / 2 : Math.min(a, b);
      const w = horizontal ? length : thickness;
      const h = horizontal ? thickness : length;
      painter.rect(x, y, w, h, shapeColor(colorBySeries ? group.key : bucket.key, value));
      hits.push({
        bucket: bucket.key,
        series: group.key,
        contains: (px, py) => px >= x && px <= x + w && py >= y && py <= y + h,
      });
      if (labels && length > 16 && thickness > 11) {
        text(format(value), x + w / 2, y + h / 2 + 4, 'center', Math.max(0, w - 4), {
          color: 'white',
        });
      }
    }
  }
  return hits;
}
