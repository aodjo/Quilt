const FONT = 'system-ui, sans-serif';
const SVG_NS = 'http://www.w3.org/2000/svg';

export interface ChartTextStyle {
  color: string;
  size?: number;
  weight?: number;
  align?: 'left' | 'center' | 'right';
  rotate?: number;
}

export interface ChartGradient {
  color: string;
  top: number;
  bottom: number;
}

export interface ChartPaint {
  fill?: string | ChartGradient;
  stroke?: string;
  lineWidth?: number;
}

export interface ChartPainter {
  measure: (text: string, style: ChartTextStyle) => number;
  text: (text: string, x: number, y: number, style: ChartTextStyle) => void;
  path: (d: string, paint: ChartPaint) => void;
  rect: (x: number, y: number, width: number, height: number, color: string) => void;
  circle: (x: number, y: number, radius: number, color: string) => void;
}

export function fitChartText(
  painter: ChartPainter,
  label: string,
  style: ChartTextStyle,
  width: number,
) {
  if (painter.measure(label, style) <= width) return label;
  const characters = Array.from(label);
  let left = 0;
  let right = characters.length;
  while (left < right) {
    const middle = Math.ceil((left + right) / 2);
    if (painter.measure(`${characters.slice(0, middle).join('')}…`, style) <= width) left = middle;
    else right = middle - 1;
  }
  return `${characters.slice(0, left).join('')}…`;
}

function setFont(context: CanvasRenderingContext2D, { size = 12, weight = 400 }: ChartTextStyle) {
  context.font = `${weight} ${size}px ${FONT}`;
}

export function canvasChartPainter(context: CanvasRenderingContext2D): ChartPainter {
  return {
    measure(text, style) {
      setFont(context, style);
      return context.measureText(text).width;
    },
    text(text, x, y, style) {
      context.save();
      setFont(context, style);
      context.fillStyle = style.color;
      context.textAlign = style.align ?? 'left';
      context.translate(x, y);
      if (style.rotate) context.rotate((style.rotate * Math.PI) / 180);
      context.fillText(text, 0, 0);
      context.restore();
    },
    path(d, { fill, stroke, lineWidth = 1 }) {
      const path = new Path2D(d);
      if (fill) {
        if (typeof fill === 'string') context.fillStyle = fill;
        else {
          const gradient = context.createLinearGradient(0, fill.top, 0, fill.bottom);
          gradient.addColorStop(0, `${fill.color}50`);
          gradient.addColorStop(1, `${fill.color}00`);
          context.fillStyle = gradient;
        }
        context.fill(path);
      }
      if (stroke) {
        context.strokeStyle = stroke;
        context.lineWidth = lineWidth;
        context.stroke(path);
      }
    },
    rect(x, y, width, height, color) {
      context.fillStyle = color;
      context.fillRect(x, y, width, height);
    },
    circle(x, y, radius, color) {
      context.fillStyle = color;
      context.beginPath();
      context.arc(x, y, radius, 0, 2 * Math.PI);
      context.fill();
    },
  };
}

function svgElement<K extends keyof SVGElementTagNameMap>(
  parent: SVGElement,
  tag: K,
  attributes: Record<string, string | number>,
) {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  parent.append(element);
  return element;
}

export function svgChartDocument() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  const measurement = document.createElement('canvas').getContext('2d')!;
  const defs = svgElement(svg, 'defs', {});
  let gradients = 0;
  const painter = (parent: SVGElement): ChartPainter => ({
    measure(text, style) {
      setFont(measurement, style);
      return measurement.measureText(text).width;
    },
    text(text, x, y, { color, size = 12, weight = 400, align = 'left', rotate }) {
      const element = svgElement(parent, 'text', {
        x,
        y,
        fill: color,
        'font-family': FONT,
        'font-size': size,
        'font-weight': weight,
        'text-anchor': align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start',
        ...(rotate && { transform: `rotate(${rotate} ${x} ${y})` }),
      });
      // XML 1.0 does not permit these control characters in user-entered labels.
      element.textContent = Array.from(text)
        .filter((char) => {
          const point = char.codePointAt(0)!;
          return (
            (point >= 0x20 && point <= 0xd7ff) ||
            (point >= 0xe000 && point <= 0xfffd) ||
            point >= 0x10000 ||
            point === 9 ||
            point === 10 ||
            point === 13
          );
        })
        .join('');
    },
    path(d, { fill = 'none', stroke = 'none', lineWidth = 1 }) {
      if (typeof fill !== 'string') {
        const id = `chart-gradient-${++gradients}`;
        const gradient = svgElement(defs, 'linearGradient', {
          id,
          gradientUnits: 'userSpaceOnUse',
          x1: 0,
          x2: 0,
          y1: fill.top,
          y2: fill.bottom,
        });
        svgElement(gradient, 'stop', {
          offset: 0,
          'stop-color': fill.color,
          'stop-opacity': 0.314,
        });
        svgElement(gradient, 'stop', { offset: 1, 'stop-color': fill.color, 'stop-opacity': 0 });
        fill = `url(#${id})`;
      }
      svgElement(parent, 'path', { d, fill, stroke, 'stroke-width': lineWidth });
    },
    rect(x, y, width, height, color) {
      svgElement(parent, 'rect', { x, y, width, height, fill: color });
    },
    circle(x, y, radius, color) {
      svgElement(parent, 'circle', { cx: x, cy: y, r: radius, fill: color });
    },
  });
  return {
    svg,
    painter: painter(svg),
    translated: (x: number, y: number) =>
      painter(svgElement(svg, 'g', { transform: `translate(${x} ${y})` })),
  };
}
