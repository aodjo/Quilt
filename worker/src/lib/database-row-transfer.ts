import { pruneDependencyLinks } from './database-dependencies';
import type { DatabaseRowMoveStructureLoss } from './database-row-move-types';
import { databaseStatusValue, defaultStatusOption } from './database-status';
import type { DbData, DbProperty, DbRow, DbValue } from './database-types';

const normalizedName = (name: string) => name.normalize('NFKC').trim().toLowerCase();
export const hasRowTransferValue = (value: DbValue | undefined): value is DbValue =>
  value !== null && value !== undefined && value !== '' && (!Array.isArray(value) || value.length > 0);

const computedTypes = new Set<DbProperty['type']>([
  'formula', 'rollup', 'unique_id', 'created_time', 'last_edited_time', 'created_by', 'last_edited_by',
]);

function compatibleProperty(source: DbProperty, target: DbProperty) {
  return source.type === target.type &&
    (source.type !== 'relation' || (!!source.relation && source.relation.databaseId === target.relation?.databaseId));
}

export function rowTransferProperties(source: DbData, target: DbData | null, rows: readonly DbRow[], canExpand: boolean) {
  const properties = [...(target?.schema.properties ?? [])];
  const mappings = new Map<string, DbProperty>();
  if (!target) return { properties, mappings };
  const valued = new Set(rows.flatMap((row) =>
    Object.entries(row.cells).filter(([, value]) => hasRowTransferValue(value)).map(([id]) => id),
  ));
  const available = new Set(properties.map(({ id }) => id));
  const eligible = source.schema.properties.filter(({ type }) => !computedTypes.has(type));
  const reserve = (from: DbProperty, to: DbProperty) => {
    available.delete(to.id);
    mappings.set(from.id, to);
  };
  for (const from of eligible) {
    const to = from.type === 'title' ? properties.find((property) => property.type === 'title') :
      properties.find((property) => property.id === from.id && compatibleProperty(from, property));
    if (to) reserve(from, to);
  }
  for (const from of eligible) {
    if (mappings.has(from.id)) continue;
    const named = properties.filter((to) => available.has(to.id) && compatibleProperty(from, to) &&
      normalizedName(from.name) === normalizedName(to.name));
    let to = named.length === 1 ? named[0] : undefined;
    if (!to && canExpand && valued.has(from.id) && from.type !== 'relation' && properties.length < 100) {
      let id = from.id;
      let suffix = 0;
      while (properties.some((property) => property.id === id)) id = `transfer_${properties.length}_${suffix++}`;
      to = { ...from, id };
      properties.push(to);
    }
    if (to) reserve(from, to);
  }
  return { properties, mappings };
}

function mappedOption(from: DbProperty, to: DbProperty, id: string) {
  const identical = to.options?.find((option) => option.id === id);
  if (identical) return identical.id;
  const original = from.options?.find((option) => option.id === id);
  if (!original) return undefined;
  const matches = to.options?.filter((option) => normalizedName(option.name) === normalizedName(original.name));
  return matches?.length === 1 ? matches[0]!.id : undefined;
}

interface TransferReferences {
  relations: ReadonlyMap<string, ReadonlySet<string>>;
  people: ReadonlySet<string>;
  invalidFiles: ReadonlySet<string>;
  statusFallback?: boolean;
}

function convertValue(from: DbProperty, to: DbProperty, value: DbValue, references: TransferReferences) {
  if ((to.type === 'select' || to.type === 'status') && typeof value === 'string') {
    const mapped = mappedOption(from, to, value);
    return {
      value: mapped ?? (to.type === 'status' && references.statusFallback !== false
        ? to.statusDefaultOptionId ?? defaultStatusOption(to, 'todo')?.id ?? to.options?.[0]?.id : undefined),
      lost: mapped === undefined,
    };
  }
  if (to.type === 'multi_select' && Array.isArray(value)) {
    const choices = (value as string[]).flatMap((id) => mappedOption(from, to, id) ?? []);
    return { value: [...new Set(choices)], lost: choices.length !== value.length };
  }
  if ((to.type === 'relation' || to.type === 'person' || to.type === 'file') && Array.isArray(value)) {
    const relation = to.relation && references.relations.get(to.relation.databaseId);
    const entries = (value as string[]).filter((entry) => to.type === 'relation'
      ? relation?.has(entry)
      : to.type === 'person' ? references.people.has(entry) : !references.invalidFiles.has(entry));
    return { value: entries, lost: entries.length !== value.length };
  }
  return { value, lost: false };
}

export function rowTransferCells(
  source: DbData, rows: readonly DbRow[], mappings: ReadonlyMap<string, DbProperty>, references: TransferReferences,
) {
  const losses: Array<{ sourceRowId: string; sourcePropertyId: string; propertyName: string }> = [];
  const properties = new Map(source.schema.properties.map((property) => [property.id, property]));
  const defaultStatusIds = source.schema.properties
    .filter((property) => property.type === 'status' && property.statusDefaultOptionId)
    .map(({ id }) => id);
  const cellsByRow = new Map(rows.map((row) => {
    const cells: DbRow['cells'] = {};
    for (const id of new Set([...Object.keys(row.cells), ...defaultStatusIds])) {
      const from = properties.get(id);
      if (!from || computedTypes.has(from.type)) continue;
      const value = databaseStatusValue(from, row.cells[id]);
      if (!hasRowTransferValue(value)) continue;
      const to = mappings.get(id);
      const converted = to ? convertValue(from, to, value, references) : { value: undefined, lost: from.type !== 'title' };
      if (converted.lost) losses.push({ sourceRowId: row.id, sourcePropertyId: from.id, propertyName: from.name });
      if (to && converted.value !== undefined) cells[to.id] = converted.value;
    }
    return [row.id, cells] as const;
  }));
  return { cellsByRow, losses };
}

/** Keep sub-item links only inside a destination that can represent them. */
export function rowTransferTopology(
  source: DbData, target: DbData | null, ids: ReadonlySet<string>, canConfigureTarget: boolean,
) {
  const bothMoving = (child: DbRow) => ids.has(child.id) && !!child.parentRowId && ids.has(child.parentRowId);
  const hasSubItems = target?.subItemsEnabled || (
    !!target && canConfigureTarget && !!source.subItemsEnabled && source.rows.some(bothMoving)
  );
  const parents = new Map<string, string>();
  const losses: DatabaseRowMoveStructureLoss = { hierarchy: 0, dependencies: 0 };
  const remaining = source.rows.filter((row) => !ids.has(row.id));
  const retainedIds = new Set(remaining.map((row) => row.id));
  for (const row of source.rows) {
    if (row.parentRowId && (ids.has(row.id) || ids.has(row.parentRowId))) {
      if (hasSubItems && bothMoving(row)) parents.set(row.id, row.parentRowId);
      else losses.hierarchy++;
    }
    for (const predecessor of row.dependsOn ?? [])
      if (ids.has(row.id) || ids.has(predecessor)) losses.dependencies++;
  }
  const rows = remaining.map((row) => {
    const pruned = pruneDependencyLinks(row, retainedIds);
    if (!row.parentRowId || retainedIds.has(row.parentRowId)) return pruned;
    const { parentRowId: _formerParent, ...root } = pruned;
    return root;
  });
  return { rows, parents, losses, subItemsEnabled: hasSubItems ? true as const : undefined };
}
