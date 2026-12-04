import { paintDatabaseChart, type ChartInk, type DrawOptions } from './databaseChartCanvas';
import { fitChartText, svgChartDocument } from './databaseChartPaint';

export type ChartExportBackground = 'light' | 'dark' | 'transparent';

interface ChartExport {
  caption: string;
  category?: string;
  value: string;
  legend: { label: string; color: string }[];
  plot?: DrawOptions;
  height: number;
}

export function exportChartSvg(
  { caption, category, value, legend, plot, height }: ChartExport,
  background: ChartExportBackground,
) {
  const { svg, painter, translated } = svgChartDocument();
  const width = 960;
  const padding = 24;
  const plotTop = 64;
  const plotHeight = plot ? height : 102;
  const dark = background === 'dark';
  const ink: ChartInk = dark
    ? { primary: '#ededee', muted: '#b0b6c1', border: '#404756' }
    : { primary: '#222832', muted: '#57616e', border: '#d6dce5' };
  const legendStyle = { color: ink.muted };
  let x = padding;
  let y = plotTop + plotHeight + 16;
  const items = legend.map(({ label, color }) => {
    const display = fitChartText(painter, label, legendStyle, width - padding * 2 - 40);
    const length = painter.measure(display, legendStyle) + 32;
    if (x + length > width - padding) {
      x = padding;
      y += 21;
    }
    const marker = { x, y, display, color };
    x += length;
    return marker;
  });
  const fullHeight = y + (items.length ? 23 : 1);
  svg.setAttribute('viewBox', `0 0 ${width} ${fullHeight}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(fullHeight));
  const title = document.createElementNS(svg.namespaceURI, 'title');
  title.textContent = 'Quilt';
  svg.prepend(title);
  if (background !== 'transparent')
    painter.rect(0, 0, width, fullHeight, dark ? '#202329' : 'white');
  const captionStyle = { color: ink.primary, size: 18, weight: 600 };
  const captionWidth = width - padding * 2;
  painter.text(
    fitChartText(painter, caption, captionStyle, captionWidth),
    padding,
    32,
    captionStyle,
  );
  if (category) {
    painter.text(
      fitChartText(painter, category, legendStyle, captionWidth),
      padding,
      50,
      legendStyle,
    );
  }
  if (plot) {
    paintDatabaseChart(translated(12, plotTop), width - 24, plotHeight, ink, plot);
  } else {
    painter.text(value, padding, 135, { color: ink.primary, size: 48, weight: 650 });
  }
  for (const item of items) {
    painter.rect(item.x, item.y - 8, 9, 9, item.color);
    painter.text(item.display, item.x + 15, item.y, legendStyle);
  }
  return new Blob([new XMLSerializer().serializeToString(svg)], {
    type: 'image/svg+xml;charset=utf-8',
  });
}

export async function chartPng(svg: Blob) {
  const url = URL.createObjectURL(svg);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    const scale = Math.min(2, 4096 / image.naturalHeight);
    canvas.width = Math.round(image.naturalWidth * scale);
    canvas.height = Math.round(image.naturalHeight * scale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('PNG encoding failed'))),
        'image/png',
      );
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function downloadChartImage(blob: Blob, name: string, extension: 'svg' | 'png') {
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = `${name.replaceAll(/[/\\:*?"<>|]/g, '-').trim() || 'chart'}.${extension}`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
