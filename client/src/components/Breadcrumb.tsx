import { Link } from 'react-router-dom';
import { useAppContext } from '../App';

interface Props {
  pageId: string;
}

export function Breadcrumb({ pageId }: Props) {
  const { pages } = useAppContext();

  // Build breadcrumb chain from parentId
  const chain: { id: string; title: string; icon: string }[] = [];
  let current = pages[pageId];
  while (current) {
    chain.unshift({ id: current.id, title: current.title, icon: current.icon });
    current = current.parentId ? pages[current.parentId] : undefined!;
  }

  if (chain.length <= 1) return null;

  return (
    <div className="breadcrumb">
      {chain.map((item, i) => {
        const isLast = i === chain.length - 1;
        const label = (
          <>
            {item.icon && <span className="bc-icon">{item.icon}</span>}
            <span>{item.title || '제목 없음'}</span>
          </>
        );
        return (
          <span key={item.id} className="bc-item">
            {i > 0 && (
              <span className="bc-sep">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                  <path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </span>
            )}
            {isLast
              ? <span className="bc-current">{label}</span>
              : <Link className="bc-link" to={`/${item.id}`}>{label}</Link>
            }
          </span>
        );
      })}
    </div>
  );
}
