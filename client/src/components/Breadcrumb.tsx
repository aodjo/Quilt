import { Link } from 'react-router-dom';
import { useAppContext } from '../App';

interface Props {
  pageId: string;
}

export function Breadcrumb({ pageId }: Props) {
  const { pages } = useAppContext();

  // Build breadcrumb chain from parentId
  const chain: { id: string; title: string }[] = [];
  let current = pages[pageId];
  while (current) {
    chain.unshift({ id: current.id, title: current.title });
    current = current.parentId ? pages[current.parentId] : undefined!;
  }

  if (chain.length <= 1) return null;

  return (
    <div className="breadcrumb">
      {chain.map((item, i) => {
        const isLast = i === chain.length - 1;
        return (
          <span key={item.id}>
            {i > 0 && <span className="bc-sep">/</span>}
            {isLast
              ? <span className="bc-current">{item.title}</span>
              : <Link className="bc-link" to={`/${item.id}`}>{item.title}</Link>
            }
          </span>
        );
      })}
    </div>
  );
}
