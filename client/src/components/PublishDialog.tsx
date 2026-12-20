import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, ExternalLink, Globe, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { databaseReaderCalendarHeaders } from '../lib/databaseCalendar';
import { PageSharingControls } from './PageSharingControls';

interface Publication {
  url: string;
  updatedAt: number;
}
interface Props {
  pageId: string;
  title: string;
  database?: boolean;
  getContent: () => string;
  onClose: () => void;
  anchorRef: RefObject<HTMLButtonElement | null>;
}

export function PublishDialog({ pageId, title, database = false, getContent, onClose, anchorRef }: Props) {
  const { t } = useI18n();
  const [tab, setTab] = useState<'share' | 'publish'>('share');
  const [publication, setPublication] = useState<Publication | null>(null),
    [canPublish, setCanPublish] = useState(false);
  const [busy, setBusy] = useState(true),
    [error, setError] = useState(''),
    [copied, setCopied] = useState(false);
  const [linkAccess, setLinkAccess] = useState<boolean | null>(null);
  const handleAccessChange = useCallback((value: boolean) => {
    setLinkAccess(value);
    setCopied(false);
  }, []);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);
  const endpoint = `/api/hosting/pages/${encodeURIComponent(pageId)}/publication`;
  const internalLink = new URL(
    `${linkAccess ? '/l/' : '/'}${encodeURIComponent(pageId)}`,
    window.location.origin,
  ).toString();
  const rect = anchorRef.current?.getBoundingClientRect(),
    width = Math.min(360, window.innerWidth - 16);
  const top = (rect?.bottom ?? 36) + 8,
    left = Math.max(
      8,
      Math.min((rect?.right ?? window.innerWidth) - width, window.innerWidth - width - 8),
    );
  useEffect(() => {
    let active = true;
    void fetch(endpoint)
      .then(async (response) => {
        if (!response.ok) throw new Error(t('publish.failed'));
        const result = await response.json();
        if (active) {
          setPublication(result.publication);
          setCanPublish(result.canPublish);
        }
      })
      .catch(() => {
        if (active) setError(t('publish.failed'));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [endpoint, t]);
  useEffect(() => {
    panelRef.current
      ?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
      ?.focus({ preventScroll: true });
    const close = () => closeRef.current();
    const outside = (event: MouseEvent) => {
      if (
        !panelRef.current?.contains(event.target as Node) &&
        !anchorRef.current?.contains(event.target as Node)
      )
        close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
        anchorRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', key);
      window.removeEventListener('resize', close);
    };
  }, [anchorRef]);
  const update = async (remove: boolean) => {
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      const response = await fetch(endpoint, {
        method: remove ? 'DELETE' : 'PUT',
        headers: { 'Content-Type': 'application/json', ...(!remove && databaseReaderCalendarHeaders()) },
        body: remove ? undefined : JSON.stringify({ title, content: getContent() }),
      });
      if (!response.ok) throw new Error(t('publish.failed'));
      const result = await response.json();
      setPublication(remove ? null : result.publication);
    } catch {
      setError(t('publish.failed'));
    } finally {
      setBusy(false);
    }
  };
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setError(t('publish.copyFailed'));
    }
  };
  return createPortal(
    <div
      className="document-share-popover"
      ref={panelRef}
      role="dialog"
      aria-label={t('publish.share')}
      style={{ top, left, width, maxHeight: Math.max(160, window.innerHeight - top - 12) }}
    >
      <div className="document-share-heading">
        <div
          role="tablist"
          aria-label={t('publish.share')}
          onKeyDown={(event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const next =
              event.key === 'Home'
                ? 'share'
                : event.key === 'End'
                  ? 'publish'
                  : tab === 'share'
                    ? 'publish'
                    : 'share';
            setTab(next);
            setCopied(false);
            panelRef.current?.querySelector<HTMLButtonElement>(`#document-${next}-tab`)?.focus();
          }}
        >
          {(['share', 'publish'] as const).map((value) => (
            <button
              key={value}
              role="tab"
              tabIndex={tab === value ? 0 : -1}
              aria-selected={tab === value}
              aria-controls={`document-${value}-panel`}
              id={`document-${value}-tab`}
              onClick={() => {
                setTab(value);
                setCopied(false);
              }}
            >
              {t(value === 'share' ? 'publish.share' : 'publish.tab')}
            </button>
          ))}
        </div>
        <button className="document-share-close" onClick={onClose} aria-label={t('publish.close')}>
          <X aria-hidden="true" />
        </button>
      </div>
      {tab === 'share' ? (
        <section
          className="document-share-panel"
          role="tabpanel"
          id="document-share-panel"
          aria-labelledby="document-share-tab"
        >
          <PageSharingControls pageId={pageId} onAccessChange={handleAccessChange} />
          <label className="document-share-label">
            {t('publish.pageLink')}
            <input readOnly value={internalLink} onFocus={(event) => event.target.select()} />
          </label>
          <div className="document-share-footer">
            <button
              className="document-primary-button"
              disabled={linkAccess === null}
              onClick={() => void copy(internalLink)}
            >
              {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              {t(copied ? 'publish.copied' : 'publish.copy')}
            </button>
          </div>
        </section>
      ) : (
        <section
          className="document-share-panel"
          role="tabpanel"
          id="document-publish-panel"
          aria-labelledby="document-publish-tab"
        >
          <div className="document-publish-summary">
            <span className="document-access-icon">
              <Globe aria-hidden="true" />
            </span>
            <div>
              <strong>{t(publication ? 'publish.published' : 'publish.webTitle')}</strong>
              <span>{t(publication ? 'publish.linkAccess' : 'publish.privateUntilPublished')}</span>
            </div>
          </div>
          <p className="document-publish-description">
            {t(database ? 'publish.databaseExplanation' : 'publish.explanation')}
          </p>
          {busy && !publication && (
            <p className="document-publish-description" role="status">
              {t('common.loading')}
            </p>
          )}
          {!canPublish && !busy && !error && (
            <p className="document-publish-description">{t('publish.ownerOnly')}</p>
          )}
          {publication && (
            <>
              <label className="document-share-label">
                {t('publish.link')}
                <span className="document-public-link">
                  <input
                    readOnly
                    value={publication.url}
                    onFocus={(event) => event.target.select()}
                  />
                  <a
                    href={publication.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={t('publish.open')}
                  >
                    <ExternalLink aria-hidden="true" />
                  </a>
                </span>
              </label>
              <div className="document-share-footer">
                <button className="document-text-button" onClick={() => void copy(publication.url)}>
                  {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                  {t(copied ? 'publish.copied' : 'publish.copy')}
                </button>
                {canPublish && (
                  <button
                    className="document-primary-button"
                    disabled={busy}
                    onClick={() => void update(false)}
                  >
                    {t('publish.update')}
                  </button>
                )}
              </div>
            </>
          )}
          {canPublish && !publication && (
            <button
              className="document-primary-button document-publish-button"
              disabled={busy}
              onClick={() => void update(false)}
            >
              {t('publish.publish')}
            </button>
          )}
          {canPublish && publication && (
            <button
              className="document-unpublish-button"
              disabled={busy}
              onClick={() => void update(true)}
            >
              {t('publish.revoke')}
            </button>
          )}
        </section>
      )}
      {error && (
        <p className="document-share-error" role="alert">
          {error}
        </p>
      )}
    </div>,
    document.body,
  );
}
