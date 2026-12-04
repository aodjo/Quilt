import { useId } from 'react';
import { X } from 'lucide-react';
import type { DbRow } from '../../lib/api';
import { useI18n } from '../../i18n';
import type { ConnectionDraft, DependencyPoint } from './useTimelineDependencies';

export interface DependencyBar {
  row: DbRow;
  placementId: string;
  groupKey?: string;
  left: number;
  right: number;
  center: number;
}

function connector(start: DependencyPoint, end: DependencyPoint, width: number) {
  const middle = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  if (end.x - start.x >= 24) {
    return {
      path: `M${start.x},${start.y} C${middle.x},${start.y} ${middle.x},${end.y} ${end.x},${end.y}`,
      middle,
    };
  }
  const after = Math.min(width, start.x + 13);
  const before = Math.max(0, end.x - 13);
  return {
    path: `M${start.x},${start.y} H${after} V${middle.y} H${before} V${end.y} H${end.x}`,
    middle: { x: (before + after) / 2, y: middle.y },
  };
}

interface Props {
  width: number;
  bars: DependencyBar[];
  rowTitle: (row: DbRow) => string;
  draft?: ConnectionDraft;
  onRemove?: (predecessorId: string, successorId: string) => void;
  saving: boolean;
}

export function TimelineDependencyEdges({ width, bars, rowTitle, draft, onRemove, saving }: Props) {
  const { t } = useI18n();
  const arrow = useId();
  const byPlacement = new Map(bars.map((bar) => [bar.placementId, bar]));
  const byRow = new Map<string, DependencyBar[]>();
  for (const bar of bars) {
    const occurrences = byRow.get(bar.row.id);
    if (occurrences) occurrences.push(bar);
    else byRow.set(bar.row.id, [bar]);
  }
  const edges = [...byRow.values()].flatMap((successors) => {
    const first = successors[0];
    const successorsByGroup = new Map(successors.map((bar) => [bar.groupKey, bar]));
    return [...new Set(first.row.dependsOn)].flatMap((rowId) => {
      const predecessors = byRow.get(rowId);
      if (!predecessors?.length) return [];
      const predecessor = predecessors.find((bar) => successorsByGroup.has(bar.groupKey)) ?? predecessors[0];
      const successor = successorsByGroup.get(predecessor.groupKey) ?? first;
      return [
        {
          predecessor: predecessor.row,
          successor: successor.row,
          predecessorPlacementId: predecessor.placementId,
          successorPlacementId: successor.placementId,
          ...connector(
            { x: predecessor.right, y: predecessor.center },
            { x: successor.left, y: successor.center },
            width,
          ),
        },
      ];
    });
  });
  const draftStart = draft && byPlacement.get(draft.predecessor.placementId);
  const draftTarget = draft?.successor && byPlacement.get(draft.successor.placementId);
  const draftEnd = draftTarget ? { x: draftTarget.left, y: draftTarget.center } : draft?.pointer;
  if (!edges.length && !(draftStart && draftEnd)) return null;

  return (
    <div className="qdb-dependency-layer">
      <svg className="qdb-dependency-connectors" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <marker
            id={arrow}
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path d="M0,0 L8,4 L0,8 Z" fill="currentColor" />
          </marker>
        </defs>
        {edges.map(({ predecessor, successor, predecessorPlacementId, successorPlacementId, path }) => (
          <path
            key={`${predecessor.id}:${successor.id}`}
            className="qdb-dependency-edge"
            data-predecessor-id={predecessor.id}
            data-successor-id={successor.id}
            data-predecessor-placement-id={predecessorPlacementId}
            data-successor-placement-id={successorPlacementId}
            d={path}
            markerEnd={`url(#${arrow})`}
            role="img"
            aria-label={t('dbx.dependencies.relationship', {
              predecessor: rowTitle(predecessor),
              successor: rowTitle(successor),
            })}
          />
        ))}
        {draftStart && draftEnd && (
          <path
            className="qdb-dependency-edge qdb-dependency-preview"
            d={connector({ x: draftStart.right, y: draftStart.center }, draftEnd, width).path}
            markerEnd={`url(#${arrow})`}
            aria-hidden="true"
          />
        )}
      </svg>
      {onRemove &&
        edges.map(({ predecessor, successor, middle }) => {
          const label = t('dbx.dependencies.removeLink', {
            predecessor: rowTitle(predecessor),
            successor: rowTitle(successor),
          });
          return (
            <button
              key={`${predecessor.id}:${successor.id}`}
              type="button"
              className="qdb-dependency-remove"
              data-predecessor-id={predecessor.id}
              data-successor-id={successor.id}
              style={{ left: Math.min(width - 10, Math.max(10, middle.x)), top: middle.y }}
              aria-label={label}
              title={label}
              disabled={saving}
              onClick={() => onRemove(predecessor.id, successor.id)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          );
        })}
    </div>
  );
}
