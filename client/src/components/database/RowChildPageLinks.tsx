import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { FileText } from 'lucide-react';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import { PageIconMark } from '../PageIconMark';
import './row-detail.css';

export function RowChildPageLinks({ pageId }: { pageId: string }) {
  const { pages, user } = useAppContext();
  const { t } = useI18n();
  const children = useMemo(() => Object.values(pages)
    .filter((child) => child.parentId === pageId && child.type === 'doc')
    .sort((left, right) => left.order - right.order), [pages, pageId]);

  if (!user || !children.length) return null;
  return (
    <ul className="qdb-row-child-pages">
      {children.map((child) => (
        <li key={child.id}>
          <Link to={`/${child.id}`}>
            {child.icon ? <PageIconMark icon={child.icon} /> : <FileText size={16} aria-hidden="true" />}
            {child.title || t('common.untitled')}
          </Link>
        </li>
      ))}
    </ul>
  );
}
