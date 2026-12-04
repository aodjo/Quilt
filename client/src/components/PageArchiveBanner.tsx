import { Archive } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useI18n } from '../i18n';
import { useAppContext } from '../App';
import type { PageArchiveControls } from '../hooks/usePageArchive';
import './page-archive.css';

export function PageArchiveBanner({ status, pageId, onUnarchive }: {
  status: PageArchiveControls;
  pageId: string;
  onUnarchive?: () => void;
}) {
  const { t, locale } = useI18n();
  const { pages } = useAppContext();
  const { archive, pending, error } = status;
  if (!archive) return error ? <p className="page-archive-error" role="alert">{error}</p> : null;
  const date = new Date(archive.archivedAt);
  return (
    <section className="page-archive-banner" data-page-archive-banner={archive.inherited ? 'inherited' : 'direct'}>
      <Archive size={17} aria-hidden="true" />
      <div className="page-archive-text" role="status">
        <strong>{t(archive.inherited ? 'page.archive.inherited' : 'page.archive.archived')}</strong>
        {archive.actorName && <span>{t('page.archive.actor', { name: archive.actorName })}</span>}
        <time dateTime={date.toISOString()}>{new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(date)}</time>
        {error && <span className="page-archive-error" role="alert">{error}</span>}
      </div>
      {archive.inherited && archive.pageId !== pageId && <Link data-page-archive-parent="" to={`/${encodeURIComponent(archive.pageId)}`}>
        {pages[archive.pageId]?.title || t('page.archive.openParent')}
      </Link>}
      {archive.canUnarchive && !archive.inherited && <button type="button" data-page-unarchive="" disabled={pending}
        onClick={onUnarchive ?? (() => void status.change(false))}>{t('page.archive.unarchive')}</button>}
    </section>
  );
}
