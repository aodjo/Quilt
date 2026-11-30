/** Shared database contract. Stored cells contain values, never executable code. */
export type DbValue = string | number | boolean | null | Array<string | number | boolean | null>;
export type DbPropertyType =
  | 'title'
  | 'text'
  | 'number'
  | 'select'
  | 'multi_select'
  | 'status'
  | 'date'
  | 'checkbox'
  | 'url'
  | 'email'
  | 'phone_number'
  | 'person'
  | 'file'
  | 'formula'
  | 'relation'
  | 'rollup'
  | 'created_time'
  | 'last_edited_time'
  | 'created_by'
  | 'last_edited_by';
export type DbColor =
  | 'gray'
  | 'brown'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'blue'
  | 'purple'
  | 'pink'
  | 'red';
export interface DbOption {
  id: string;
  name: string;
  color: DbColor;
}
export type DbAggregation =
  | 'show_original'
  | 'unique'
  | 'count'
  | 'count_values'
  | 'sum'
  | 'average'
  | 'min'
  | 'max'
  | 'percent_checked'
  | 'earliest_date'
  | 'latest_date';
export type DbViewAggregation =
  | DbAggregation
  | 'count_unique'
  | 'count_empty'
  | 'count_not_empty'
  | 'percent_empty'
  | 'percent_not_empty';
export interface DbProperty {
  id: string;
  name: string;
  type: DbPropertyType;
  options?: DbOption[];
  description?: string;
  icon?: string;
  formula?: string;
  relation?: { databaseId: string };
  rollup?: { relationPropertyId: string; propertyId: string; aggregation: DbAggregation };
  numberFormat?: 'number' | 'percent' | 'currency';
}
export interface DbRow {
  id: string;
  cells: Record<string, DbValue>;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  updatedBy?: string;
  pageId?: string;
}
export interface DbFilter {
  id: string;
  propertyId: string;
  operator:
    | 'contains'
    | 'not_contains'
    | 'starts_with'
    | 'ends_with'
    | 'equals'
    | 'not_equals'
    | 'is_empty'
    | 'is_not_empty'
    | 'gt'
    | 'gte'
    | 'lt'
    | 'lte'
    | 'before'
    | 'after'
    | 'is_checked'
    | 'is_unchecked';
  value?: DbValue;
}
export interface DbSort {
  propertyId: string;
  direction: 'asc' | 'desc';
}
export interface DbView {
  id: string;
  name: string;
  type: 'table' | 'board' | 'gallery' | 'list' | 'calendar';
  filters: DbFilter[];
  filterMode: 'and' | 'or';
  sorts: DbSort[];
  hiddenProperties: string[];
  propertyOrder: string[];
  widths: Record<string, number>;
  groupBy?: string;
  dateProperty?: string;
  aggregations?: Record<string, DbViewAggregation>;
  compactCounts?: string[];
  showPageIcons?: boolean;
  wrappedProperties?: string[];
  frozenThrough?: string;
}
export interface DbData {
  version: 2;
  revision: number;
  title: string;
  schema: { properties: DbProperty[] };
  rows: DbRow[];
  views: DbView[];
  defaultViewId: string;
  /** Response-only fields; authorization is applied before resolving relations. */
  computed?: Record<string, Record<string, DbValue>>;
  errors?: Record<string, Record<string, string>>;
  relationOptions?: Record<string, Array<{ id: string; title: string }>>;
  rowIcons?: Record<string, string>;
  permission?: 'full' | 'edit' | 'comment' | 'view';
}
export type DbMutation =
  | { type: 'row.add'; row: DbRow }
  | { type: 'row.update'; id: string; cells: Record<string, DbValue> }
  | { type: 'row.fillTitle'; id: string; title: string }
  | { type: 'row.delete'; id: string }
  | { type: 'row.duplicate'; id: string; newId: string }
  | { type: 'row.move'; id: string; beforeId: string | null }
  | {
      type: 'property.add';
      property: DbProperty;
      placement?: { viewId: string; anchorId: string; side: 'left' | 'right' };
    }
  | { type: 'property.update'; id: string; patch: Partial<DbProperty> }
  | { type: 'property.option.add'; id: string; option: DbOption }
  | { type: 'property.delete'; id: string }
  | { type: 'property.reorder'; ids: string[] }
  | { type: 'view.add'; view: DbView }
  | { type: 'view.update'; id: string; patch: Partial<DbView> }
  | { type: 'view.column.resize'; id: string; propertyId: string; width: number }
  | { type: 'view.delete'; id: string };
