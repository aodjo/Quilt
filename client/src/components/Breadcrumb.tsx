import { PageIconMark } from './PageIconMark';
import { Link } from 'react-router-dom';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';

interface Props {
  pageId: string;
  inline?: boolean;
}

export function Breadcrumb({ pageId, inline = false }: Props) {
  const { t } = useI18n();
  const { pages } = useAppContext();

  // Build breadcrumb chain from parentId
  const chain: { id: string; title: string; icon: string }[] = [];
  let current = pages[pageId];
  while (current) {
    chain.unshift({ id: current.id, title: current.title, icon: current.icon });
    current = current.parentId ? pages[current.parentId] : undefined!;
  }

  if (!chain.length || (!inline && chain.length <= 1)) return null;

  return (
    <div className={`breadcrumb${inline ? ' breadcrumb-inline' : ''}`}>
      {chain.map((item, i) => {
        const isLast = i === chain.length - 1;
        const label = (
          <>
            {item.icon && <span className="bc-icon"><PageIconMark icon={item.icon} /></span>}
            <span>{item.title || t('common.untitled')}</span>
          </>
        );
        return (
          <span key={item.id} className="bc-item">
            {i > 0 && <span className="bc-sep">/</span>}
            {isLast ? (
              <span className="bc-current">{label}</span>
            ) : (
              <Link className="bc-link" to={`/${item.id}`}>
                {label}
              </Link>
            )}
          </span>
        );
      })}
    </div>
  );
}
