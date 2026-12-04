import { createContext, useContext } from 'react';
import { SIDEBAR_PIN_LIMIT, type SidebarChange, type SidebarPinTarget, type SidebarTab, type SidebarViewPin } from '../../../worker/src/lib/sidebar-types';

export const sidebarLayoutEvents = ['focus', 'quilt:database-view-index-changed', 'quilt:page-permissions', 'quilt:page-archive-changed'] as const;

export interface SidebarLayoutState {
  tabs: SidebarTab[];
  active: SidebarTab;
  ready: boolean;
  readFailed: boolean;
  saving: boolean;
  error: string;
  workspaceId: string;
  select: (id: string) => void;
  change: (operation: SidebarChange) => Promise<boolean>;
  refresh: () => Promise<void>;
}

export const SidebarLayoutContext = createContext<SidebarLayoutState | null>(null);
export const useSidebarLayout = () => useContext(SidebarLayoutContext);

function isSameTarget(pin: SidebarViewPin, target: SidebarPinTarget) {
  return target.kind === 'linked' ? pin.kind === 'linked' && pin.viewId === target.linkId :
    pin.kind === 'database' && pin.databaseId === target.databaseId && pin.viewId === target.viewId;
}

export interface SidebarPinAction { pinned: boolean; disabled: boolean; run: () => void }

export function sidebarPinAction(layout: SidebarLayoutState | null, target: SidebarPinTarget): SidebarPinAction | undefined {
  if (!layout?.ready) return;
  const { active } = layout;
  const pin = active.pins.find((entry) => isSameTarget(entry, target));
  return {
    pinned: !!pin,
    disabled: layout.saving || (!pin && active.pins.length >= SIDEBAR_PIN_LIMIT),
    run: () => {
      void layout.change(pin ? { type: 'pin.delete', tabId: active.id, pinId: pin.id } : { type: 'pin.add', tabId: active.id, target });
    },
  };
}
