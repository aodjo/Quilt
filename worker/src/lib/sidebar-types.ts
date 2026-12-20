import { filterConditions } from './database-filters';
import type { DbProperty, DbView } from './database-types';

export const SIDEBAR_HOME_TAB = 'home';
export const SIDEBAR_TAB_LIMIT = 6;
export const SIDEBAR_PIN_LIMIT = 3;
export const SIDEBAR_NAME_LIMIT = 100;
export const SIDEBAR_PIN_ITEM_LIMITS = [5, 10, 15, 20] as const;
export const SIDEBAR_PIN_DEFAULT_ITEM_LIMIT = SIDEBAR_PIN_ITEM_LIMITS[0];
export const SIDEBAR_PIN_VIEW_TYPES = ['table', 'board', 'gallery', 'list', 'timeline'] as const;
export const SIDEBAR_PIN_COMPUTED_TYPES = ['formula', 'rollup'] as const;

export type SidebarPinItemLimit = typeof SIDEBAR_PIN_ITEM_LIMITS[number];
export type SidebarPinViewType = typeof SIDEBAR_PIN_VIEW_TYPES[number];
export type SidebarPinTarget =
  | { kind: 'database'; databaseId: string; viewId: string }
  | { kind: 'linked'; linkId: string };

export interface SidebarViewPin {
  id: string;
  kind: SidebarPinTarget['kind'];
  databaseId: string;
  databaseName: string;
  viewId: string;
  viewType: DbView['type'];
  name: string;
  hostPageId?: string;
  blockId?: string;
  /** A readable saved view can be opened after its configuration changes. */
  previewAvailable?: false;
  label?: string;
  itemLimit?: number;
  hidePageIcon?: boolean;
}

export interface SidebarTab {
  id: string;
  name?: string;
  pins: SidebarViewPin[];
  /** Existing pins can be hidden when their page is unavailable. */
  pinCount?: number;
}

export interface SidebarLayout {
  tabs: SidebarTab[];
}

export type SidebarPinPatch = { label?: string | null; itemLimit?: number; hidePageIcon?: boolean };

export type SidebarChange =
  | { type: 'tab.add'; id: string; name: string }
  | { type: 'tab.rename'; id: string; name: string }
  | { type: 'tab.delete'; id: string }
  | { type: 'tab.move'; id: string; beforeId: string | null }
  | { type: 'pin.add'; tabId: string; target: SidebarPinTarget }
  | { type: 'pin.delete'; tabId: string; pinId: string }
  | { type: 'pin.move'; tabId: string; pinId: string; beforeId: string | null }
  | { type: 'pin.update'; tabId: string; pinId: string; patch: SidebarPinPatch };

type SidebarPinView = Pick<DbView, 'type' | 'groupBy' | 'subGroupBy' | 'groupSettings' | 'subGroupSettings'> &
  Partial<Pick<DbView, 'filters' | 'sorts'>>;

export function canPinSidebarView(view: SidebarPinView, properties: readonly Pick<DbProperty, 'id' | 'type'>[]): boolean {
  if (!SIDEBAR_PIN_VIEW_TYPES.some((type) => type === view.type) ||
      view.groupBy || view.subGroupBy || view.groupSettings?.propertyId || view.subGroupSettings?.propertyId)
    return false;
  const computed = new Set(properties.filter((property) =>
    SIDEBAR_PIN_COMPUTED_TYPES.some((type) => type === property.type)).map(({ id }) => id));
  return !filterConditions(view.filters ?? []).some(({ propertyId }) => computed.has(propertyId)) &&
    !(view.sorts ?? []).some(({ propertyId }) => computed.has(propertyId));
}
