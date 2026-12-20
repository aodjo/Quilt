import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { PAGE_ANALYTICS_PERIODS } from '../../../worker/src/lib/page-analytics-types';
import {
  fetchAccountPageViewMode, fetchPageAnalytics, fetchPageViewPreference, updateAccountPageViewMode,
  updatePageViewPreference, workspacePageAnalyticsChannel, type AccountPageViewMode, type PageAnalytics, type PageAnalyticsPeriod,
  type PageViewMode, type PageViewPreference,
} from '../lib/api';
import { useI18n } from '../i18n';
import './page-analytics.css';

const periodDefault: PageAnalyticsPeriod = 28;

export function AccountPageViewSettings() {
  const { t } = useI18n();
  const id = useId();
  const [mode, setMode] = useState<AccountPageViewMode>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void fetchAccountPageViewMode(request.signal).then(({ mode }) => {
      if (!request.signal.aborted) setMode(mode);
    }).catch(() => { if (!request.signal.aborted) setError(true); });
    return () => request.abort();
  }, []);
  async function save(next: AccountPageViewMode) {
    setSaving(true);
    setError(false);
    try { setMode((await updateAccountPageViewMode(next)).mode); }
    catch { setError(true); }
    finally { setSaving(false); }
  }

  return <section className="settings-section" aria-label={t('page.analytics.privacy')}>
    <div className="settings-section-title">{t('page.analytics.privacy')}</div>
    <div className="settings-field">
      <label htmlFor={id} className="settings-label">{t('page.analytics.myViewHistory')}</label>
      <select id={id} className="settings-input" value={mode ?? ''} disabled={!mode || saving}
        onChange={(event) => void save(event.currentTarget.value as AccountPageViewMode)}>
        {!mode && <option value="">{t('common.loading')}</option>}
        <option value="anonymous">{t('page.analytics.anonymous')}</option>
        <option value="record">{t('page.analytics.record')}</option>
        <option value="off">{t('page.analytics.off')}</option>
      </select>
      <span className="settings-hint">{t('page.analytics.accountHint')}</span>
      {error && <p role="alert">{t('page.analytics.saveFailed')}</p>}
    </div>
  </section>;
}

function AnalyticsChart({ analytics }: { analytics: PageAnalytics }) {
  const { t, locale } = useI18n();
  const days = analytics.days;
  const [focused, setFocused] = useState(days.length - 1);
  const daysAxis = useRef<HTMLDivElement>(null);
  const dayFormat = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const format = (date: string) => dayFormat.format(new Date(`${date}T00:00:00Z`));
  const largest = Math.max(1, ...days.map(({ views }) => views));
  const active = days[focused] ?? days.at(-1);
  if (!active) return null;
  return <>
    <div className="page-analytics-totals">
      <div><strong data-page-analytics-views="">{analytics.views.toLocaleString(locale)}</strong>{t('page.analytics.totalViews')}</div>
      <div><strong data-page-analytics-unique="">{analytics.uniqueViewers.toLocaleString(locale)}</strong>{t('page.analytics.uniqueViewers')}</div>
    </div>
    <div ref={daysAxis} className="page-analytics-graph" aria-label={t('page.analytics.dailyViews')} role="group">
      {days.map(({ date, views, uniqueViewers }, index) => {
        const description = t('page.analytics.daySummary', { date: format(date), views, unique: uniqueViewers });
        return <button key={date} type="button" title={description} aria-label={description}
          tabIndex={index === focused ? 0 : -1} aria-pressed={index === focused}
          onMouseEnter={() => setFocused(index)} onFocus={() => setFocused(index)} onClick={() => setFocused(index)}
          onKeyDown={(event) => {
            const next = event.key === 'ArrowLeft' ? Math.max(index - 1, 0)
              : event.key === 'ArrowRight' ? Math.min(index + 1, days.length - 1)
                : event.key === 'Home' ? 0 : event.key === 'End' ? days.length - 1 : undefined;
            if (next === undefined) return;
            event.preventDefault();
            daysAxis.current?.querySelectorAll('button')[next]?.focus();
          }}>
          {!!views && <span style={{ height: `${views / largest * 100}%` }} />}
        </button>;
      })}
    </div>
    <div className="page-analytics-axis" aria-hidden="true">
      <span>{format(days[0]!.date)}</span><span>{format(days.at(-1)!.date)}</span>
    </div>
    <p className="page-analytics-day">{t('page.analytics.daySummary', {
      date: format(active.date), views: active.views, unique: active.uniqueViewers,
    })}</p>
  </>;
}

export function PageAnalyticsDialog({ pageId, canReadAnalytics, onClose, theme }: {
  pageId: string;
  canReadAnalytics: boolean;
  onClose: () => void;
  theme?: 'light' | 'dark';
}) {
  const { t, locale } = useI18n();
  const node = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [period, setPeriod] = useState<PageAnalyticsPeriod>(periodDefault);
  const [result, setResult] = useState<{ period: PageAnalyticsPeriod; analytics: PageAnalytics }>();
  const [viewError, setViewError] = useState<PageAnalyticsPeriod>();
  const [preference, setPreference] = useState<PageViewPreference>();
  const [preferenceError, setPreferenceError] = useState(false);
  const [saving, setSaving] = useState(false);
  const preferenceRequest = useRef<AbortController>(null);
  const workspaceEnabled = preference?.workspaceEnabled;
  const analytics = result?.period === period ? result.analytics : undefined;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });

  useLayoutEffect(() => {
    const dialog = node.current;
    if (!dialog) return;
    const previous = document.activeElement;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    if (!canReadAnalytics || workspaceEnabled !== true) return;
    const request = new AbortController();
    void fetchPageAnalytics(pageId, period, request.signal).then((data) => {
      if (request.signal.aborted) return;
      setResult({ period, analytics: data });
      setViewError(undefined);
    }).catch(() => {
      if (request.signal.aborted) return;
      setResult(undefined);
      setViewError(period);
    });
    return () => request.abort();
  }, [pageId, period, canReadAnalytics, workspaceEnabled]);
  useEffect(() => {
    const refresh = () => {
      preferenceRequest.current?.abort();
      const request = new AbortController();
      preferenceRequest.current = request;
      void fetchPageViewPreference(pageId, request.signal).then((data) => {
        if (request.signal.aborted) return;
        setPreference(data);
        setPreferenceError(false);
      }).catch(() => { if (!request.signal.aborted) setPreferenceError(true); });
    };
    refresh();
    const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(workspacePageAnalyticsChannel);
    channel?.addEventListener('message', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      channel?.close();
      window.removeEventListener('focus', refresh);
      preferenceRequest.current?.abort();
    };
  }, [pageId]);

  async function changeMode(mode: PageViewMode) {
    preferenceRequest.current?.abort();
    setSaving(true);
    setPreferenceError(false);
    try { setPreference(await updatePageViewPreference(pageId, mode)); }
    catch { setPreferenceError(true); }
    finally { setSaving(false); }
  }

  return createPortal(
    <dialog ref={node} data-theme={theme} className="page-analytics-dialog" aria-labelledby={title}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="page-analytics-panel">
        <header>
          <h2 id={title}>{t(canReadAnalytics ? 'page.analytics.title' : 'page.analytics.myViewHistory')}</h2>
          <button type="button" aria-label={t('publish.close')} onClick={onClose}><X size={19} /></button>
        </header>
        {workspaceEnabled === false && <p role="status">{t('page.analytics.workspaceOff')}</p>}
        {canReadAnalytics && workspaceEnabled === true && <>
          <label className="page-analytics-period">
            {t('page.analytics.period')}
            <select value={period} onChange={(event) => {
              const next = PAGE_ANALYTICS_PERIODS.find((entry) => entry === Number(event.currentTarget.value));
              if (next) { setViewError(undefined); setPeriod(next); }
            }}>
              {PAGE_ANALYTICS_PERIODS.map((days) =>
                <option key={days} value={days}>{t('page.analytics.days', { count: days })}</option>)}
            </select>
          </label>
          {viewError === period ? <p role="alert">{t('page.analytics.loadFailed')}</p>
            : analytics ? <AnalyticsChart analytics={analytics} key={period} />
              : <p role="status">{t('common.loading')}</p>}
          {analytics && <>
            {(analytics.createdBy || analytics.lastEditedBy) && <dl className="page-analytics-attribution">
              {analytics.createdBy && <div><dt>{t('page.analytics.creator')}</dt>
                <dd>{analytics.createdBy.name}<time dateTime={new Date(analytics.createdBy.at).toISOString()}>{date.format(analytics.createdBy.at)}</time></dd></div>}
              {analytics.lastEditedBy && <div><dt>{t('page.analytics.lastEditor')}</dt>
                <dd>{analytics.lastEditedBy.name}<time dateTime={new Date(analytics.lastEditedBy.at).toISOString()}>{date.format(analytics.lastEditedBy.at)}</time></dd></div>}
            </dl>}
            <section className="page-analytics-viewers">
              <h3>{t('page.analytics.viewers')}</h3>
              {analytics.viewers.length ? <ul>{analytics.viewers.map(({ id, name, at }) =>
                <li key={id}><span>{name}</span><time dateTime={new Date(at).toISOString()}>{date.format(at)}</time></li>)}</ul>
                : <p>{t('page.analytics.noViewers')}</p>}
            </section>
          </>}
        </>}
        <section className="page-analytics-preferences" aria-label={t('page.analytics.privacy')}>
          <label>
            {t('page.analytics.myViewHistory')}
            <select value={preference?.pageMode ?? ''} disabled={!preference || preference.accountMode === 'off' || saving}
              onChange={(event) => void changeMode(event.currentTarget.value as PageViewMode)}>
              {!preference && <option value="">{t('common.loading')}</option>}
              <option value="default">{t('page.analytics.inherit')}</option>
              <option value="record">{t('page.analytics.record')}</option>
              <option value="off">{t('page.analytics.off')}</option>
            </select>
          </label>
          <p>{t(preference?.accountMode === 'off' ? 'page.analytics.accountOff' : 'page.analytics.pageHint')}</p>
          {preferenceError && <p role="alert">{t('page.analytics.saveFailed')}</p>}
        </section>
      </div>
    </dialog>,
    document.body,
  );
}
