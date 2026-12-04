import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  chartPng,
  downloadChartImage,
  exportChartSvg,
  type ChartExportBackground,
} from '../../lib/databaseChartExport';

type ExportData = Parameters<typeof exportChartSvg>[0];

export function ChartExportDialog({
  chart,
  name,
  onClose,
}: {
  chart: ExportData;
  name: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [background, setBackground] = useState<ChartExportBackground>('light');
  const [preview, setPreview] = useState('');
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<'copied' | 'error'>();
  const svg = useMemo(() => exportChartSvg(chart, background), [chart, background]);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useLayoutEffect(() => {
    const url = URL.createObjectURL(svg);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [svg]);
  const canCopy = typeof ClipboardItem !== 'undefined' && !!navigator.clipboard?.write;
  const save = async (action: 'svg' | 'png' | 'copy') => {
    setStatus(undefined);
    setPending(true);
    try {
      if (action === 'copy') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': chartPng(svg) })]);
        setStatus('copied');
      } else {
        downloadChartImage(action === 'svg' ? svg : await chartPng(svg), name, action);
      }
    } catch {
      setStatus('error');
    } finally {
      setPending(false);
    }
  };
  return (
    <dialog
      className="qdb-chart-drilldown qdb-chart-export"
      ref={dialog}
      aria-label={t('dbx.chart.export')}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="qdb-chart-drilldown-card">
        <header>
          <h2>{t('dbx.chart.export')}</h2>
          <button type="button" onClick={onClose} aria-label={t('dbx.close')}>
            <X size={18} />
          </button>
        </header>
        <label>
          {t('dbx.chart.export.background')}
          <select
            aria-label={t('dbx.chart.export.background')}
            value={background}
            onChange={(event) => setBackground(event.target.value as ChartExportBackground)}
          >
            {(['light', 'dark', 'transparent'] as const).map((theme) => (
              <option key={theme} value={theme}>
                {t(`dbx.chart.export.${theme}`)}
              </option>
            ))}
          </select>
        </label>
        <div className="qdb-chart-export-preview">
          {preview && <img src={preview} alt={t('dbx.chart.export.preview')} />}
        </div>
        <div className="qdb-chart-export-actions">
          {canCopy && (
            <button type="button" disabled={pending} onClick={() => void save('copy')}>
              {t('dbx.chart.export.copy')}
            </button>
          )}
          <button type="button" disabled={pending} onClick={() => void save('png')}>
            {t('dbx.chart.export.png')}
          </button>
          <button type="button" disabled={pending} onClick={() => void save('svg')}>
            {t('dbx.chart.export.svg')}
          </button>
        </div>
        {status && <p role="status">{t(`dbx.chart.export.${status}`)}</p>}
      </div>
    </dialog>
  );
}
