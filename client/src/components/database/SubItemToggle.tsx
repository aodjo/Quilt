import { ChevronDown, ChevronRight } from 'lucide-react';
import { useI18n } from '../../i18n';

export function SubItemToggle({
  name,
  depth,
  count,
  expanded,
  onToggle,
}: {
  name: string;
  depth: number;
  count: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const label = t(expanded ? 'dbx.subItems.collapse' : 'dbx.subItems.expand', { name });
  return (
    <span className="qdb-subitem-indent" style={{ paddingInlineStart: Math.min(depth, 6) * 13 }}>
      {count > 0 ? (
        <button
          type="button"
          className="qdb-subitem-toggle"
          aria-expanded={expanded}
          aria-label={label}
          title={label}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
        >
          {expanded ? (
            <ChevronDown size={14} aria-hidden="true" />
          ) : (
            <ChevronRight size={14} aria-hidden="true" />
          )}
          <small aria-hidden="true">{count}</small>
        </button>
      ) : (
        <span className="qdb-subitem-spacer" aria-hidden="true" />
      )}
    </span>
  );
}
