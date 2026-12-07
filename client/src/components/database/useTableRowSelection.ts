import { useEffect, useState } from 'react';

const desktopQuery = '(min-width: 801px) and (pointer: fine)';
type Group = string | null;
type Placement = { key: string; row: { id: string }; groupKey?: string };
type Selection = {
  context: string;
  included: Map<string, Group>;
  excluded: Set<string>;
  groups: Set<Group>;
  anchor?: Placement;
};

const blank = (context: string): Selection => ({
  context, included: new Map(), excluded: new Set(), groups: new Set(),
});

function selectedRows(selection: Selection | undefined, candidates: ReadonlyMap<Group, readonly string[]>) {
  if (!selection) return new Set<string>();
  const includedByGroup = new Map<Group, Set<string>>();
  const matching = new Set<string>();
  for (const [id, group] of selection.included) {
    if (!includedByGroup.has(group)) includedByGroup.set(group, new Set(candidates.get(group)));
    if (includedByGroup.get(group)?.has(id)) matching.add(id);
  }
  for (const group of selection.groups) {
    for (const id of candidates.get(group) ?? []) matching.add(id);
  }
  for (const id of selection.excluded) matching.delete(id);
  return matching;
}

export function useTableRowSelection(
  context: string,
  writable: boolean,
  candidates: ReadonlyMap<Group, readonly string[]>,
  visible: readonly Placement[],
) {
  const [desktop, setDesktop] = useState(() => typeof window !== 'undefined' && window.matchMedia(desktopQuery).matches);
  const [stored, setStored] = useState<Selection>();
  const enabled = writable && desktop;
  useEffect(() => {
    const media = window.matchMedia(desktopQuery);
    const change = () => setDesktop(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);

  const active = enabled && stored?.context === context ? stored : undefined;
  if (stored && !active) setStored(undefined);
  const ids = selectedRows(active, candidates);

  const replaceRows = (placements: readonly Placement[]) => {
    if (!enabled) return;
    setStored({ ...blank(context), included: new Map(placements.map(({ row, groupKey }) => [row.id, groupKey ?? null])) });
  };

  const relocateRows = (rowIds: readonly string[], group: Group) => {
    setStored((current) => {
      if (current?.context !== context) return current;
      const matching = selectedRows(current, candidates);
      const included = new Map(current.included);
      for (const id of rowIds) if (matching.has(id)) included.set(id, group);
      return { ...current, included };
    });
  };

  const toggleRow = (placement: Placement, range: boolean) => {
    if (!enabled) return;
    setStored((stored) => {
      const current = stored?.context === context ? stored : blank(context);
      const included = new Map(current.included), excluded = new Set(current.excluded);
      const from = range && current.anchor?.groupKey === placement.groupKey
        ? visible.findIndex(({ key }) => key === current.anchor?.key) : -1;
      const to = from >= 0 ? visible.findIndex(({ key }) => key === placement.key) : -1;
      if (from >= 0 && to >= 0) {
        for (const { row, groupKey } of visible.slice(Math.min(from, to), Math.max(from, to) + 1)) {
          if (groupKey !== placement.groupKey) continue;
          included.set(row.id, groupKey ?? null);
          excluded.delete(row.id);
        }
        return { ...current, included, excluded };
      }
      const id = placement.row.id;
      if (selectedRows(current, candidates).has(id)) {
        included.delete(id);
        excluded.add(id);
      } else {
        included.set(id, placement.groupKey ?? null);
        excluded.delete(id);
      }
      return { ...current, included, excluded, anchor: placement };
    });
  };

  const toggleScope = (group: Group, selectOnly = false) => {
    const members = candidates.get(group) ?? [];
    if (!enabled || !members.length) return;
    setStored((stored) => {
      const current = stored?.context === context ? stored : blank(context);
      const matching = selectedRows(current, candidates);
      const remove = !selectOnly && members.every((id) => matching.has(id));
      if (group === null && remove) return undefined;
      const included = new Map(current.included), excluded = new Set(current.excluded), groups = new Set(current.groups);
      if (remove) groups.delete(group);
      else groups.add(group);
      for (const id of members) {
        if (remove) {
          included.delete(id);
          excluded.add(id);
        } else excluded.delete(id);
      }
      return { ...current, included, excluded, groups };
    });
  };

  const scopeChecked = (group: Group): boolean | 'mixed' => {
    const members = candidates.get(group) ?? [];
    const count = members.filter((id) => ids.has(id)).length;
    return count === 0 ? false : count === members.length ? true : 'mixed';
  };

  return { enabled, desktop, ids, explicitOnly: !active?.groups.size, replaceRows, relocateRows, toggleRow, toggleScope,
    scopeChecked, clear: () => setStored(undefined) };
}
