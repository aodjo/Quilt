/** Shared database contract. Stored cells contain values, never executable code. */
export type DbValue = string | number | boolean | null | Array<string | number | boolean | null>;
export type DbPlace = [name: string, address: string, latitude: number | null, longitude: number | null];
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
  | 'place'
  | 'person'
  | 'file'
  | 'formula'
  | 'relation'
  | 'rollup'
  | 'unique_id'
  | 'button'
  | 'created_time'
  | 'last_edited_time'
  | 'created_by'
  | 'last_edited_by';
export const DATABASE_COLORS = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'] as const;
export const DATABASE_OPTION_COLORS = ['default', ...DATABASE_COLORS] as const;
export type DbColor = (typeof DATABASE_COLORS)[number];
export type DbOptionColor = (typeof DATABASE_OPTION_COLORS)[number];
export type DbStatusCategory = 'todo' | 'inProgress' | 'complete';
export interface DbOption {
  id: string;
  name: string;
  color: DbOptionColor;
  statusCategory?: DbStatusCategory;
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
export type DbRollupAggregation = DbAggregation | 'date_range';
export type DbViewAggregation =
  | DbAggregation
  | 'count_unique'
  | 'count_empty'
  | 'count_not_empty'
  | 'percent_empty'
  | 'percent_not_empty';
export const DATABASE_BUTTON_TARGET_TYPES = [
  'title', 'text', 'number', 'select', 'multi_select', 'status', 'date', 'checkbox', 'url', 'email', 'phone_number', 'person', 'relation',
] as const;
export type DbButtonOpenTarget =
  | { kind: 'row'; mode: DbRowOpenMode }
  | { kind: 'created'; mode: DbRowOpenMode; creationId?: string }
  | { kind: 'page'; pageId: string; mode?: DbRowOpenMode }
  | { kind: 'url'; url: string };
export type DbButtonOpen = DbButtonOpenTarget | { kind: 'variable'; variableId: string; mode: DbRowOpenMode };
export const MAX_BUTTON_OPEN_ACTIONS = 5;
export const MAX_BUTTON_PERSON_TARGETS = 200;
export type DbButtonEditMode = 'replace' | 'add' | 'remove';
export type DbButtonPersonEdit = {
  propertyId: string;
  propertyType: 'person';
  people: { mode: DbButtonEditMode; userIds: string[]; includeActor?: boolean };
  mode?: never;
  value?: never;
  formula?: never;
};
export type DbButtonEdit = DbButtonPersonEdit | ({
  propertyId: string;
  propertyType: Exclude<(typeof DATABASE_BUTTON_TARGET_TYPES)[number], 'person'>;
  mode?: Exclude<DbButtonEditMode, 'replace'>;
} & ({ value: DbValue; formula?: never } | { formula: string; value?: never }));
export const MAX_BUTTON_ROW_EDIT_ACTIONS = 20;
export interface DbButtonRowEdit {
  id: string;
  edits: DbButtonEdit[];
}
export interface DbButtonCreatedItem {
  databaseId: string;
  rowId: string;
  pageId: string;
}
export interface DbButtonCreatePage {
  databaseId: string | null;
  templateId?: string | null;
  edits?: DbButtonEdit[];
}
export const MAX_BUTTON_PAGE_CREATE_ACTIONS = 5;
export const MAX_BUTTON_PAGE_EDIT_ACTIONS = 5;
export interface DbButtonEditPages {
  databaseId: string | null;
  selection: { kind: 'all' } | {
    kind: 'filtered';
    mode: DbFilterMode;
    filters: DbFilterExpression[];
    propertyTypes: Record<string, DbPropertyType>;
  };
  edits: DbButtonEdit[];
}
export const MAX_BUTTON_MESSAGE_LENGTH = 2000;
export const MAX_BUTTON_NOTIFICATION_RECIPIENTS = 20;
export const MAX_BUTTON_CONFIRMATION_LENGTH = 500;
export const MAX_BUTTON_CONFIRMATIONS = 20;
export const MAX_BUTTON_MESSAGE_PARTS = 24;
export const MAX_BUTTON_VARIABLES = 20;
export const BUTTON_MESSAGE_CONTEXT = ['row', 'creator', 'actor', 'runDate', 'runTime'] as const;
export type DbButtonMessagePart =
  | { type: 'text'; text: string }
  | { type: 'property'; propertyId: string }
  | { type: 'user'; userId: string }
  | { type: 'variable'; variableId: string }
  | { type: 'formula'; source: string }
  | { type: 'context'; value: (typeof BUTTON_MESSAGE_CONTEXT)[number] };
export type DbButtonMessage = string | DbButtonMessagePart[];
export interface DbButtonConfirmation {
  message: DbButtonMessage;
  accept: string;
  cancel: string;
}
export const buttonMessageProperty = (property: Pick<DbProperty, 'type'>) =>
  !['button', 'file', 'relation'].includes(property.type);
export type DbButtonPageReference =
  | { kind: 'row' }
  | { kind: 'created'; creationId?: string }
  | { kind: 'page'; pageId: string };
export type DbButtonVariable = {
  id: string;
  name: string;
} & ({ formula: string; page?: never } | { page: DbButtonPageReference; formula?: never });
export type DbButtonStep =
  | 'confirm' | `confirm:${string}` | 'editRow' | `editRow:${string}` | `editPages:${number}` | 'create' | `createPage:${string}`
  | 'pageIcon' | 'notify' | 'open' | `openPage:${string}` | `variables:${number}`;
export type DbButtonConfirmationPhase = `confirmation:${number}`;
export type DbButtonPhase = 'beforeConfirmation' | 'afterConfirmation' | DbButtonConfirmationPhase;
export interface DbButtonSettings {
  label?: string;
  confirm?: DbButtonConfirmation;
  confirmations?: Array<DbButtonConfirmation & { id: string }>;
  open?: DbButtonOpen;
  openPages?: Array<{ id: string; target: DbButtonOpen }>;
  pageIcon?: string;
  edits?: DbButtonEdit[];
  rowEdits?: DbButtonRowEdit[];
  editPages?: DbButtonEditPages[];
  variables?: DbButtonVariable[][];
  order?: DbButtonStep[];
  notify?: {
    recipients: { kind: 'people'; userIds: string[]; includeActor?: boolean } | { kind: 'property'; propertyId: string };
    message: DbButtonMessage;
  };
  create?: DbButtonCreatePage;
  createPages?: Array<DbButtonCreatePage & { id: string }>;
}
export interface DbProperty {
  id: string;
  name: string;
  type: DbPropertyType;
  options?: DbOption[];
  /** Status shown when a row has no explicit option. */
  statusDefaultOptionId?: string | null;
  description?: string;
  icon?: string;
  formula?: string;
  relation?: {
    databaseId: string;
    limit?: 1;
    inversePropertyId?: string;
    /** Storage only. The counterpart must be restored from this archive before links are mirrored. */
    inverseArchiveId?: string;
    displayPropertyIds?: string[];
    displayPropertyOrder?: string[];
    /** Response only. Stored links stay intact when their target row is missing. */
    hiddenRowIds?: string[];
  };
  rollup?: { relationPropertyId: string; propertyId: string; aggregation: DbRollupAggregation };
  numberFormat?: 'number' | 'percent' | 'currency';
  personNotifications?: 'users' | 'none';
  uniqueIdPrefix?: string;
  button?: DbButtonSettings;
}
export interface DbDeletedProperty {
  id: string;
  name: string;
  type: DbPropertyType;
  deletedAt: number;
  deletionId: string;
}
export interface DbRow {
  id: string;
  /** Assigned by the source database. Independent of view order and display prefix. */
  uniqueNumber?: number;
  cells: Record<string, DbValue>;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  updatedBy?: string;
  pageId?: string;
  /** Omit to inherit the database's row page width. */
  pageFullWidth?: boolean;
  parentRowId?: string;
  dependsOn?: string[];
  /** Server-side receipt for retrying creation from a template. */
  templateRequestHash?: string;
}

export interface DbTemplate {
  id: string;
  name: string;
  cells: Record<string, DbValue>;
  content: string;
}
export interface DbDependencySettings {
  mode: 'overlap' | 'preserve' | 'none';
  avoidWeekends: boolean;
  startPropertyId?: string;
  endPropertyId?: string;
}
export const DATABASE_FILTER_OPERATORS = [
  'contains', 'not_contains', 'starts_with', 'ends_with', 'equals', 'not_equals',
  'is_empty', 'is_not_empty', 'gt', 'gte', 'lt', 'lte', 'before', 'after',
  'on_or_before', 'on_or_after', 'is_between', 'is_relative',
  'is_checked', 'is_unchecked',
] as const;
export const DATABASE_FILTER_DEPTH = 3;
export const DATABASE_FILTER_LIMIT = 50;
export const DATABASE_SORT_LIMIT = 20;

export type DbFilterMode = 'and' | 'or';
export type DbStatusFilterTarget =
  | { type: 'category'; value: DbStatusCategory }
  | { type: 'option'; value: string };
export type DbRelativeDateUnit = 'day' | 'week' | 'month' | 'year';
export type DbRelativeDate =
  | { kind: 'point'; unit: DbRelativeDateUnit; offset: number }
  | { kind: 'window'; unit: DbRelativeDateUnit; direction: 'past' | 'future'; count: number }
  | { kind: 'current'; unit: DbRelativeDateUnit };
export interface DbFilter {
  id: string;
  propertyId: string;
  operator: (typeof DATABASE_FILTER_OPERATORS)[number];
  value?: DbValue;
  statusTargets?: DbStatusFilterTarget[];
  relativeDate?: DbRelativeDate;
  dateRange?: { start?: string; end?: string };
  dateEndpoint?: 'start' | 'end';
}
export interface DbFilterGroup {
  type: 'group';
  id: string;
  mode: DbFilterMode;
  filters: DbFilterExpression[];
}
export type DbFilterExpression = DbFilter | DbFilterGroup;
export type DbViewPreferences = Pick<DbView, 'filters' | 'filterMode' | 'sorts'>;
export interface DbConditionalColorRule {
  condition: DbFilter;
  color: DbColor | 'default' | 'property';
  applyTo: 'row' | 'property';
}
export type DbConditionalColorOperation =
  | { type: 'add'; rule: DbConditionalColorRule }
  | {
      type: 'update';
      id: string;
      patch: Partial<Omit<DbConditionalColorRule, 'condition'>> & {
        condition?: Omit<DbFilter, 'id' | 'propertyId'>;
      };
    }
  | { type: 'remove'; id: string }
  | { type: 'move'; id: string; beforeId: string | null };
export interface DbSort {
  propertyId: string;
  direction: 'asc' | 'desc';
}

export function databaseSortPropertyAllowed(property: Pick<DbProperty, 'type' | 'rollup'>): boolean {
  return property.type !== 'rollup' || property.rollup?.aggregation !== 'date_range';
}

export function pruneDatabaseSorts(sorts: readonly DbSort[], properties: readonly DbProperty[]): DbSort[] {
  const available = new Set(properties.filter(databaseSortPropertyAllowed).map(({ id }) => id));
  return sorts.filter(({ propertyId }) => available.has(propertyId));
}
export type DbRowOpenMode = 'side' | 'center' | 'page';
export type DbRowPropertyVisibility = 'show' | 'hideIfEmpty' | 'hide';
export type DbRowPropertyMovePosition = 'before' | 'after';
export type DbRowPropertyPlacement = 'main' | 'details';
export interface DbRowPropertyModule {
  propertyId: string;
  area: DbRowPropertyPlacement;
}
export type DbRowPropertyModuleOperation =
  | { type: 'set'; propertyId: string; area: DbRowPropertyPlacement | null }
  | { type: 'move'; propertyId: string; targetId: string; position: DbRowPropertyMovePosition };
export interface DbRowPageOptions {
  fullWidth?: boolean;
  hidePropertyIcons?: boolean;
  pageDiscussions?: boolean;
  inlineComments?: 'default' | 'minimal';
}
export interface DbRowLayoutTab {
  id: string;
  name: string;
  sourceId: string;
  viewId: string;
  /** Relation on the source database whose rows must reference the current item. */
  relationPropertyId?: string;
}
export interface DbRowLayoutTabs {
  enabled: boolean;
  tabs: DbRowLayoutTab[];
}
export type DbRowLayoutTabOperation =
  | { type: 'mode'; tabbed: boolean }
  | { type: 'add'; tab: DbRowLayoutTab }
  | { type: 'rename'; id: string; name: string }
  | { type: 'relation'; id: string; propertyId: string | null }
  | { type: 'move'; id: string; targetId: string; position: DbRowPropertyMovePosition }
  | { type: 'delete'; id: string };
export const MAX_DATABASE_ROW_LAYOUT_TABS = 30;
export const MAX_DATABASE_ROW_LAYOUT_TAB_NAME_LENGTH = 100;
export interface DbRowPropertySection {
  id: string;
  name: string;
  propertyIds: string[];
}
export type DbRowPropertySectionOperation =
  | { type: 'add'; id: string; name: string }
  | { type: 'rename'; id: string; name: string }
  | { type: 'delete'; id: string }
  | { type: 'move'; id: string; targetId: string; position: DbRowPropertyMovePosition }
  | { type: 'assign'; propertyId: string; sectionId: string };
export const MAX_ROW_PINNED_PROPERTIES = 15;
export const DATABASE_VIEW_TYPES = ['table', 'board', 'gallery', 'list', 'calendar', 'timeline', 'chart', 'map', 'feed', 'dashboard', 'form'] as const;
export const DASHBOARD_WIDGET_LIMIT = 12;
export const DASHBOARD_ROW_WIDGET_LIMIT = 4;
export const DASHBOARD_MIN_ROW_HEIGHT = 180;
export const DASHBOARD_MAX_ROW_HEIGHT = 1000;
export const DASHBOARD_MAX_WIDGET_WEIGHT = 100;
export interface DbDashboardWidget {
  id: string;
  sourceId?: string;
  viewId: string;
  width: number;
}
export interface DbDashboardRow {
  id: string;
  height: number;
  widgets: DbDashboardWidget[];
}
export interface DbDashboardFilter {
  scope: 'shared' | 'source';
  sourceId?: string;
  propertyName: string;
  propertyType: DbPropertyType;
  /** Shared select and status choices use labels across independent schemas. */
  condition: DbFilter;
}
export const FEED_LOAD_LIMITS = [10, 25, 50, 100] as const;
export interface DatabaseFeedReaction {
  emoji: string;
  count: number;
  reacted: boolean;
}
export const DATABASE_FORM_PROPERTY_TYPES = [
  'title', 'text', 'number', 'select', 'multi_select', 'date', 'checkbox', 'url', 'email', 'phone_number', 'file', 'person', 'relation', 'place',
] as const;
export type DbFormPropertyType = (typeof DATABASE_FORM_PROPERTY_TYPES)[number];
export type DbFormChoiceDisplay = 'list' | 'dropdown';
export const MAX_DATABASE_PROPERTIES = 100;
export const MAX_DATABASE_PROPERTY_OPTIONS = 200;
export const MAX_DATABASE_PROPERTY_NAME_LENGTH = 200;

export interface DbFormQuestion {
  propertyId: string;
  label?: string;
  description?: string;
  required?: true;
  longAnswer?: boolean;
  choiceDisplay?: DbFormChoiceDisplay;
  maxChoices?: number;
  syncPropertyName?: false;
  showWhen?: DbFormQuestionCondition;
}

export interface DbFormQuestionCondition {
  propertyId: string;
  optionId: string;
}

export interface DbFormView {
  title?: string;
  description?: string;
  icon?: string;
  cover?: string;
  questions: DbFormQuestion[];
  workspaceResponses?: true;
  submitScreen?: DbFormSubmitScreen;
}

export interface DbFormSubmitScreen {
  buttonText?: string;
  buttonColor?: DbOptionColor;
  confirmationTitle?: string;
  confirmationBody?: string;
}

export type DbFormNewProperty = Pick<DbProperty, 'id' | 'type' | 'name' | 'options'>;

export interface DbFormPropertyEdit {
  id: string;
  type: DbPropertyType;
  typeAfter?: DbFormPropertyType;
  name?: { before: string; after: string };
  options?: { before: DbOption[]; after: DbOption[] };
}

export interface DbFormPropertySnapshot {
  propertyId: string;
  type: DbFormPropertyType;
  options?: DbOption[];
  rows: Array<[id: string, createdAt: string, value: DbValue]>;
  templates: Array<[id: string, value: DbValue]>;
}

export type DbFormAudience = 'closed' | 'workspace' | 'public';
export const DATABASE_FORM_SUBMISSION_ACCESS = ['none', 'view', 'comment', 'edit', 'full'] as const;
export type DbFormSubmissionAccess = (typeof DATABASE_FORM_SUBMISSION_ACCESS)[number];

export interface DbFormSharing {
  audience: DbFormAudience;
  canChange: boolean;
  publicToken?: string;
  workspaceAnonymous?: true;
  submissionAccess?: Exclude<DbFormSubmissionAccess, 'none'>;
  publicExcludedQuestions?: string[];
  publicRelationQuestions?: string[];
}

export interface DbFormEmailPreference {
  enabled: boolean;
  mailConfigured: boolean;
  emailVerified: boolean;
}

export interface DbFormResponseQuestion extends Omit<DbFormQuestion, 'syncPropertyName'> {
  label: string;
  type: DbFormPropertyType;
  options?: Pick<DbOption, 'id' | 'name' | 'color'>[];
}

export interface DbFormReference {
  id: string;
  name: string;
}

export interface DbFormResponseSchema {
  title: string;
  description?: string;
  icon?: string;
  cover?: string;
  questions: DbFormResponseQuestion[];
  submitScreen?: DbFormSubmitScreen;
  responseIdentity?: { kind: 'anonymous' } | { kind: 'named'; name: string };
}

export interface DbFormSubmitResult {
  success: true;
  responsePageId?: string;
}

export interface DbFormSubmissionPage {
  questions: DbFormResponseQuestion[];
  cells: Record<string, DbValue>;
  canEdit: boolean;
  people?: DbFormReference[];
  relatedPages?: Record<string, DbFormReference[]>;
}
export const TIMELINE_LOAD_LIMITS = [10, 25, 50, 100, 250] as const;
export const TIMELINE_SCALES = ['hours', 'day', 'week', 'biweek', 'month', 'quarter', 'year', 'fiveYears'] as const;
export type DbTimelineScale = (typeof TIMELINE_SCALES)[number];
export const DEFAULT_TIMELINE_SCALE: DbTimelineScale = 'month';
export const DATABASE_CHART_TYPES = ['vertical', 'horizontal', 'line', 'donut', 'number'] as const;
export const DATABASE_CHART_AGGREGATIONS = [
  'count', 'count_values', 'count_unique', 'sum', 'average', 'median', 'min', 'max',
] as const;
export const DATABASE_CHART_SORTS = ['labelAsc', 'labelDesc', 'valueAsc', 'valueDesc'] as const;
export const DATABASE_CHART_DATE_BUCKETS = ['day', 'week', 'month', 'quarter', 'year'] as const;
export const DATABASE_CHART_PALETTES = ['colorful', 'blue', 'teal', 'violet', 'orange'] as const;
export const DATABASE_CHART_HEIGHTS = ['small', 'medium', 'large', 'extraLarge'] as const;
export const DATABASE_CHART_DONUT_LABELS = ['none', 'value', 'percentage', 'category'] as const;
export const DATABASE_CHART_GRID_DIRECTIONS = ['value', 'category', 'both'] as const;

export interface DbChartConfig {
  kind?: (typeof DATABASE_CHART_TYPES)[number];
  aggregation?: (typeof DATABASE_CHART_AGGREGATIONS)[number];
  sort?: (typeof DATABASE_CHART_SORTS)[number];
  dateBucket?: (typeof DATABASE_CHART_DATE_BUCKETS)[number];
  palette?: (typeof DATABASE_CHART_PALETTES)[number];
  height?: (typeof DATABASE_CHART_HEIGHTS)[number];
  donutLabels?: (typeof DATABASE_CHART_DONUT_LABELS)[number];
  gridDirection?: (typeof DATABASE_CHART_GRID_DIRECTIONS)[number];
  categoryProperty?: string;
  valueProperty?: string;
  seriesProperty?: string;
  omitZero?: boolean;
  cumulative?: boolean;
  showLabels?: boolean;
  showGrid?: boolean;
  showLegend?: boolean;
  showCategoryName?: boolean;
  showValueName?: boolean;
  smoothLine?: boolean;
  gradientArea?: boolean;
  showDonutTotal?: boolean;
  colorByValue?: boolean;
  hiddenCategories?: DbChartGroupScope;
  hiddenSeries?: DbChartGroupScope;
}

export interface DbChartGroupScope {
  propertyId: string;
  dateBucket?: DbChartConfig['dateBucket'];
  keys: string[];
}

export interface DbChartSlice {
  category?: DbChartGroupScope;
  series?: DbChartGroupScope;
  measure?: { propertyId: string; aggregation: NonNullable<DbChartConfig['aggregation']> };
  search?: string;
  empty?: boolean;
}

export interface DbTimelineColumn {
  propertyId: string;
  visible: boolean;
  width?: number;
  aggregation?: DbViewAggregation;
}

export type DbGroupMode =
  | 'exact' | 'initial' | 'day' | 'week' | 'month' | 'year' | 'relative' | 'numberRange'
  | 'statusCategory';

export interface DbGroupRange {
  min: number;
  max: number;
  step: number;
}

export interface DbGroupSettings {
  propertyId: string;
  mode?: DbGroupMode;
  range?: DbGroupRange;
  timeZone?: string;
  /** Preserves Monday-based bucket identities from older date-week settings. */
  weekStartsOn?: 1;
  sort?: 'manual' | 'asc' | 'desc';
  order?: string[];
  hidden?: string[];
  hideEmpty?: boolean;
}

export interface DbView {
  id: string;
  name: string;
  type: (typeof DATABASE_VIEW_TYPES)[number];
  filters: DbFilterExpression[];
  filterMode: DbFilterMode;
  sorts: DbSort[];
  hiddenProperties: string[];
  propertyOrder: string[];
  widths: Record<string, number>;
  statusDisplay?: Record<string, 'checkbox'>;
  conditionalColors?: DbConditionalColorRule[];
  groupBy?: string;
  groupSettings?: DbGroupSettings | null;
  subGroupBy?: string;
  subGroupSettings?: DbGroupSettings | null;
  dateProperty?: string;
  calendarDisplayUnit?: 'month' | 'week';
  mapBy?: string;
  calendarShowWeekends?: boolean;
  timelineEndProperty?: string;
  timelineScale?: DbTimelineScale;
  timelineTableVisible?: boolean;
  timelineColumns?: DbTimelineColumn[];
  timelineLoadLimit?: number;
  rowOrder?: string[];
  chart?: DbChartConfig;
  form?: DbFormView;
  chartSlices?: DbChartSlice[];
  aggregations?: Record<string, DbViewAggregation>;
  compactCounts?: string[];
  showPageIcons?: boolean;
  feedShowAuthor?: boolean;
  dashboard?: DbDashboardRow[];
  dashboardFilters?: DbDashboardFilter[];
  feedWrapProperties?: boolean;
  feedLoadLimit?: (typeof FEED_LOAD_LIMITS)[number];
  wrappedProperties?: string[];
  frozenThrough?: string;
  rowOpenMode?: DbRowOpenMode | null;
  subItemsDisplay?: 'nested' | 'flat' | 'cards';
  subItemsFilter?: 'parents' | 'all' | 'children';
  /** Omit to inherit the database default. Null selects a blank page. */
  defaultTemplateId?: string | null;
}

export function defaultCalendarHiddenProperties(properties: readonly DbProperty[]): string[] {
  return properties.filter(({ type }) => type !== 'title').map(({ id }) => id);
}

export function supportsNestedSubItems(type: DbView['type']): boolean {
  return type === 'table' || type === 'list' || type === 'timeline';
}

export function withDefaultSubItemFilter(view: DbView, enabled: boolean | undefined): DbView {
  if (!enabled || !supportsNestedSubItems(view.type) || view.subItemsFilter !== undefined) return view;
  return { ...view, subItemsFilter: 'parents' };
}

export interface DbData {
  version: 2;
  revision: number;
  title: string;
  schema: { properties: DbProperty[] };
  rows: DbRow[];
  /** The containing page remains after its original source was removed or moved. */
  primaryRetired?: boolean;
  /** Highest ID allocated in this database, including numbers of removed rows. */
  uniqueIdCounter?: number;
  /** Direct archive state of materialized row pages, projected by the server. */
  archivedRowIds?: string[];
  /** Included only in the response to a recorded or reversed cell edit. */
  rowHistory?: DbRowHistoryResult;
  /** Only returned by the button mutation that created the item. */
  buttonCreatedItem?: DbButtonCreatedItem;
  buttonCreatedItems?: Record<string, DbButtonCreatedItem>;
  /** Navigation requested by the button phase that just completed. */
  buttonOpened?: DbButtonOpenTarget;
  buttonOpenedUrl?: string;
  buttonConfirmationMessage?: string;
  views: DbView[];
  defaultViewId: string;
  /** View definitions still used by source references after their tabs were left elsewhere. */
  retainedSourceViewIds?: string[];
  templates?: DbTemplate[];
  defaultTemplateId?: string;
  subItemsEnabled?: true;
  dependencies?: DbDependencySettings;
  /** Database-wide presentation on row pages. Omit a property to always show it. */
  rowPropertyVisibility?: Record<string, Exclude<DbRowPropertyVisibility, 'show'>>;
  /** Database-wide row page sequence. Omit to use the non-title schema order. */
  rowPropertyOrder?: string[];
  /** Ordered properties displayed in the row page header. */
  rowPinnedProperties?: string[];
  /** Ordered groups and their member properties in a row page. */
  rowPropertySections?: DbRowPropertySection[];
  /** Omit to display the regular properties in the main article. */
  rowPropertyPlacement?: 'details';
  /** Ordered standalone property modules on the row page. */
  rowPropertyModules?: DbRowPropertyModule[];
  /** Sparse row page defaults. */
  rowPageOptions?: { fullWidth?: true; hidePropertyIcons?: true; pageDiscussions?: false; inlineComments?: 'minimal' };
  /** Shared item page layout. Custom tabs can remain configured while disabled. */
  rowLayoutTabs?: DbRowLayoutTabs;
  /** Read-only data embedded when publishing a database. */
  publishedRowLayout?: {
    views: Record<string, DbData>;
    bodies?: Record<string, string>;
    rowScopes?: Record<string, Record<string, string[]>>;
  };
  /** Reader clock pinned at publication for otherwise moving date conditions. */
  dateFilterSnapshot?: { now: string; timeZone: string; weekStartsOn: number };
  /** A shared lock with per-editor exceptions. Responses expose at most the caller's exception. */
  structureLock?: { unlockedFor?: string[] };
  /** Response-only fields; authorization is applied before resolving relations. */
  computed?: Record<string, Record<string, DbValue>>;
  errors?: Record<string, Record<string, string>>;
  relationOptions?: Record<string, DbRelationOption[]>;
  relationCreatePermissions?: Record<string, true>;
  rowIcons?: Record<string, string>;
  feedAuthors?: Record<string, string>;
  permission?: 'full' | 'edit' | 'comment' | 'view';
}

export interface DbRelationOption {
  id: string;
  title: string;
  /** Number of rendered display values that precede the title. */
  titleIndex?: number;
  displayValues?: Array<{
    property: Pick<DbProperty, 'id' | 'name' | 'type' | 'options' | 'numberFormat' | 'rollup'>;
    value: DbValue;
    choices?: Array<Pick<DbRelationOption, 'id' | 'title'>>;
  }>;
}

export const databaseRelationDisplayPropertyAllowed = ({ type }: Pick<DbProperty, 'type'>): boolean =>
  !['title', 'button', 'created_by', 'last_edited_by', 'file'].includes(type);

export interface DbRelationCreateRequest {
  title: string;
  requestId: string;
  expectedTargetId: string;
  expectedSelection: string[];
}

export interface DbRelationCreateResult {
  data: DbData;
  rowId: string;
}

export interface DbRowHistoryResult {
  id: string;
  state: 'applied' | 'undone';
  changed: boolean;
}
export const DATABASE_ROW_LAYOUT_FIELDS = [
  'rowPropertyVisibility',
  'rowPropertyOrder',
  'rowPinnedProperties',
  'rowPropertySections',
  'rowPropertyPlacement',
  'rowPropertyModules',
  'rowPageOptions',
  'rowLayoutTabs',
] as const satisfies readonly (keyof DbData)[];
export type DbLinkedPropertyOperation =
  | { type: 'property.add'; property: DbProperty; anchorId?: string | null; side?: 'left' | 'right'; inverseName?: string }
  | { type: 'property.duplicate'; id: string; newId: string };

export type DbTableRowGroupMove = {
  type: 'view.row.groupMove';
  id: string;
  rowIds: string[];
  beforeId: string | null;
  propertyId: string;
  updates: Array<{ id: string; value: DbValue }>;
  expectedRevision: number;
  historyId?: string;
};

export type DbTableRowParentMove = {
  type: 'view.row.parentMove';
  id: string;
  rowIds: string[];
  parentRowId: string | null;
  beforeId: string | null;
  expectedRevision: number;
  historyId?: string;
};

export type DbBoardRowMove = {
  type: 'view.row.boardMove';
  id: string;
  rowId: string;
  beforeId: string | null;
  cells: Record<string, DbValue>;
  expectedRevision: number;
  historyId?: string;
};

export type DbMutation =
  | { type: 'database.lock'; scope: 'everyone' | 'personal'; locked: boolean }
  | { type: 'database.rowLayout.reset' }
  | { type: 'database.rowLayout.tabs'; operation: DbRowLayoutTabOperation }
  | { type: 'database.subItems'; enabled: boolean }
  | { type: 'database.dependencies'; config: DbDependencySettings | null }
  | { type: 'database.propertyVisibility'; propertyId: string; visibility: DbRowPropertyVisibility }
  | { type: 'database.rowProperty.pin'; propertyId: string; pinned: boolean }
  | { type: 'database.rowProperty.section'; operation: DbRowPropertySectionOperation }
  | { type: 'database.rowProperty.placement'; placement: DbRowPropertyPlacement }
  | { type: 'database.rowProperty.module'; operation: DbRowPropertyModuleOperation }
  | { type: 'database.rowPage.options'; patch: DbRowPageOptions }
  | {
      type: 'database.rowProperty.move';
      propertyId: string;
      targetId: string;
      position: DbRowPropertyMovePosition;
      scope?: 'pinned' | 'section';
    }
  | { type: 'row.add'; row: DbRow; templateId?: string | null; viewId?: string }
  | { type: 'row.update'; id: string; cells: Record<string, DbValue>; historyId?: string }
  | { type: 'row.runButton'; id: string; propertyId: string; expected: DbButtonSettings; requestId?: string; phase?: DbButtonPhase }
  | { type: 'row.bulkUpdate'; ids: string[]; cells: Record<string, DbValue>; mode?: 'replace' | 'add' | 'remove'; historyId?: string }
  | {
      type: 'row.paste';
      requestId: string;
      historyId?: string;
      updates: Array<{ id: string; cells: Record<string, DbValue> }>;
      append?: Array<{ id: string; cells: Record<string, DbValue> }>;
      viewId?: string;
    }
  | { type: 'row.history'; historyId: string; direction: 'undo' | 'redo'; requestId: string }
  | { type: 'row.pageWidth'; id: string; rowFullWidth: boolean | null }
  | { type: 'row.reparent'; id: string; parentRowId: string | null }
  | { type: 'row.dependency'; id: string; predecessorId: string; enabled: boolean }
  | { type: 'row.delete'; id: string }
  | { type: 'row.bulkDelete'; ids: string[] }
  | { type: 'row.duplicate'; id: string; newId: string }
  | { type: 'row.bulkDuplicate'; rows: Array<{ id: string; newId: string }> }
  | { type: 'row.move'; id: string; beforeId: string | null }
  | { type: 'template.add'; template: DbTemplate }
  | { type: 'template.update'; id: string; patch: Partial<Omit<DbTemplate, 'id'>> }
  | { type: 'template.delete'; id: string }
  | { type: 'template.duplicate'; id: string; newId: string; name?: string }
  | { type: 'template.default'; id: string | null; viewId?: string; inherit?: boolean }
  | {
      type: 'property.add';
      property: DbProperty;
      placement?: { viewId: string; anchorId: string; side: 'left' | 'right' };
      inverseName?: string;
    }
  | { type: 'property.update'; id: string; patch: Partial<DbProperty> }
  | { type: 'property.relationDisplay'; id: string; databaseId: string; displayPropertyIds: string[]; displayPropertyOrder?: string[] }
  | { type: 'property.relationInverse'; id: string; databaseId: string; inverseName: string | null; patch?: Partial<DbProperty> }
  | { type: 'property.duplicate'; id: string; newId: string; viewId?: string }
  | { type: 'property.option.add'; id: string; option: DbOption }
  | { type: 'property.option.color'; id: string; optionId: string; color: DbOptionColor }
  | { type: 'property.delete'; id: string }
  | { type: 'property.reorder'; ids: string[] }
  | {
      type: 'view.add';
      view: DbView;
      subItemsEnabled?: boolean;
      dependencies?: DbDependencySettings | null;
      mapPlaceName?: string;
    }
  | {
      type: 'view.update';
      id: string;
      patch: Partial<DbView>;
      expectedDashboard?: DbDashboardRow[];
      expectedDashboardFilters?: DbDashboardFilter[];
      expectedViewPreferences?: Partial<DbViewPreferences>;
      formProperties?: DbFormNewProperty[];
      formPropertyEdits?: DbFormPropertyEdit[];
      subItemsEnabled?: boolean;
      dependencies?: DbDependencySettings | null;
      mapPlaceName?: string;
    }
  | {
      type: 'view.chart.group.visibility';
      id: string;
      axis: 'category' | 'series';
      propertyId: string;
      dateBucket?: DbChartGroupScope['dateBucket'];
      key: string;
      hidden: boolean;
    }
  | { type: 'view.conditionalColor'; id: string; operation: DbConditionalColorOperation }
  | ({ type: 'view.row.move'; id: string; beforeId: string | null; historyId?: string } &
      ({ rowId: string; rowIds?: never } | { rowId?: never; rowIds: string[] }))
  | { type: 'view.row.order'; id: string; rowOrder: string[]; expectedSorts: DbSort[]; expectedRevision?: number; historyId?: string }
  | DbTableRowGroupMove
  | DbTableRowParentMove
  | DbBoardRowMove
  | { type: 'view.timeline.column.move'; id: string; propertyId: string; targetId: string; side: 'before' | 'after' }
  | { type: 'view.timeline.column.aggregate'; id: string; propertyId: string; aggregation: DbViewAggregation | '' }
  | { type: 'view.column.resize'; id: string; propertyId: string; width: number }
  | { type: 'view.duplicate'; id: string; newId: string; name?: string }
  | { type: 'view.move'; id: string; beforeId: string | null }
  | { type: 'view.delete'; id: string };

export type DbViewRowOrderMutation = Extract<DbMutation, { type: 'view.row.move' | 'view.row.order' | 'view.row.groupMove' | 'view.row.parentMove' | 'view.row.boardMove' }>;

export function isDatabaseViewRowOrderMutation(action: DbMutation): action is DbViewRowOrderMutation {
  return action?.type === 'view.row.move' || action?.type === 'view.row.order' || action?.type === 'view.row.groupMove' ||
    action?.type === 'view.row.parentMove' || action?.type === 'view.row.boardMove';
}

export type DbBulkRowMutation = Extract<DbMutation, {
  type: 'row.bulkUpdate' | 'row.bulkDelete' | 'row.bulkDuplicate' | 'row.paste' | 'row.history';
}>;
