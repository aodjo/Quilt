import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { DragEvent, MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, Eye, GripVertical, MessageCircle, PanelRight, Pin, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { DATABASE_ROW_LAYOUT_FIELDS, MAX_ROW_PINNED_PROPERTIES } from '../../../../worker/src/lib/database-types';
import type {
  DbData,
  DbOption,
  DbProperty,
  DbRow,
  DbRowPageOptions,
  DbRowPropertyModuleOperation,
  DbRowPropertyMovePosition as MovePosition,
  DbRowPropertyPlacement,
  DbRowPropertySection,
  DbRowPropertySectionOperation,
  DbRowPropertyVisibility,
  DbValue,
} from '../../../../worker/src/lib/database-types';
import { databaseRowPropertyOrder } from '../../../../worker/src/lib/database';
import { canCommentOnProperty } from '../../../../worker/src/lib/database-property-comments';
import { useI18n } from '../../i18n';
import { canDuplicateDatabaseProperty, propertyTypeIcon } from '../../lib/databaseCells';
import { rowValue } from '../../lib/databaseView';
import { CellEditor, type CellChoice, type ChangeOptionColor, type CreateRelationPage, type UpdateRelationDisplay } from './CellValue';
import type { RunDatabaseButton } from './DatabaseButtonCell';
import { useRowPropertySectionCollapse } from './useRowPropertySectionCollapse';
import { COMMENT_LOCATION_EVENT, type CommentLocationDetail } from './commentLocation';
import { RowCommentContext } from './rowCommentContext';
import './row-detail.css';

const AUDIT_PROPERTIES = new Set([
  'unique_id',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
]);
const VISIBILITIES: DbRowPropertyVisibility[] = ['show', 'hideIfEmpty', 'hide'];
const PROPERTY_DRAG_TYPE = 'application/x-quilt-row-property';
const EDITING_POPUPS = '.qdb-cell-popover:popover-open,.qdb-row-visibility-popover:popover-open,.qdb-row-property-menu:popover-open,dialog[open],.quilt-slash-menu,.quilt-context-menu,.quilt-mention-menu,.quilt-format-toolbar,.quilt-ai-prompt';

function hasPropertyValue(property: DbProperty, value: DbValue, error?: string) {
  if (property.type === 'button') return true;
  if (error) return true;
  if (property.type === 'checkbox') return value === true;
  if (property.type === 'formula' || property.type === 'rollup')
    return (Array.isArray(value) ? value : [value]).some((item) =>
      item !== null && item !== '' && item !== false);
  return value !== null && value !== '' && (!Array.isArray(value) || value.length > 0);
}

type Field = {
  property: DbProperty;
  value: DbValue;
  visibility: DbRowPropertyVisibility;
  error?: string;
  hidden: boolean;
};
type FieldFocus = { rowId: string; propertyId: string; element: HTMLElement };
type PropertySurface = 'row' | 'settings' | 'pinned' | 'pinned-settings';
type MoveScope = 'pinned' | 'section';
type PropertyMove = { propertyId: string; targetId: string; position: MovePosition; scope?: MoveScope };
type SectionGroup = { section: DbRowPropertySection; fields: Field[] };
type PageSettingChange =
  | { scope: 'database'; patch: DbRowPageOptions }
  | { scope: 'row'; width: boolean | null };
type MoveSource = {
  rowId: string;
  propertyId: string;
  surface: PropertySurface;
  control: HTMLButtonElement;
};
const isPinSurface = (surface: PropertySurface) => surface === 'pinned' || surface === 'pinned-settings';
const inSettings = (surface: PropertySurface) => surface === 'settings' || surface === 'pinned-settings';

function watchSettingsPosition(
  popover: HTMLDivElement,
  trigger: HTMLButtonElement,
  layout: HTMLDivElement | null,
  alignment: 'start' | 'end' = 'end',
) {
  const viewport = window.visualViewport;
  const padding = 8;
  const gap = 4;
  const preferredMax = Number.parseFloat(
    getComputedStyle(popover).getPropertyValue('--qdb-row-settings-max-height'),
  ) || 380;
  let frame = 0;
  let active = true;
  const setPixels = (property: 'left' | 'top' | 'maxWidth' | 'maxHeight', value: number) => {
    const pixels = `${Math.floor(value)}px`;
    if (popover.style[property] !== pixels) popover.style[property] = pixels;
  };
  const place = () => {
    if (!popover.isConnected || !trigger.isConnected || !popover.matches(':popover-open')) {
      stop();
      return;
    }
    const anchor = trigger.getBoundingClientRect();
    const left = (viewport?.offsetLeft ?? 0) + padding;
    const top = (viewport?.offsetTop ?? 0) + padding;
    const right = left + (viewport?.width ?? innerWidth) - 2 * padding;
    const bottom = top + (viewport?.height ?? innerHeight) - 2 * padding;
    if (anchor.bottom < top - padding || anchor.top > bottom + padding ||
        anchor.right < left - padding || anchor.left > right + padding) {
      popover.hidePopover();
      return;
    }
    setPixels('maxWidth', Math.max(0, right - left));
    const border = popover.offsetHeight - popover.clientHeight;
    const desired = Math.min(preferredMax, popover.scrollHeight + border);
    const above = Math.max(0, anchor.top - gap - top);
    const below = Math.max(0, bottom - anchor.bottom - gap);
    const opensBelow = below >= desired || (above < desired && below >= above);
    const available = opensBelow ? below : above;
    setPixels('maxHeight', Math.min(preferredMax, available));
    const box = popover.getBoundingClientRect();
    const alignedLeft = alignment === 'start' ? anchor.left : anchor.right - box.width;
    setPixels('left', Math.max(left, Math.min(alignedLeft, right - box.width)));
    setPixels('top', opensBelow
      ? Math.max(top, anchor.bottom + gap)
      : Math.min(bottom - box.height, anchor.top - gap - box.height));
  };
  const schedule = () => {
    if (!active || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      place();
    });
  };
  const onScroll = (event: Event) => {
    if (event.target instanceof Node && popover.contains(event.target)) return;
    schedule();
  };
  const observer = new ResizeObserver(schedule);
  const stop = () => {
    if (!active) return;
    active = false;
    cancelAnimationFrame(frame);
    observer.disconnect();
    window.removeEventListener('resize', schedule);
    window.removeEventListener('scroll', onScroll, true);
    viewport?.removeEventListener('resize', schedule);
    viewport?.removeEventListener('scroll', schedule);
  };
  observer.observe(popover);
  observer.observe(trigger);
  if (layout) observer.observe(layout);
  if (trigger.parentElement) observer.observe(trigger.parentElement);
  window.addEventListener('resize', schedule);
  window.addEventListener('scroll', onScroll, true);
  viewport?.addEventListener('resize', schedule);
  viewport?.addEventListener('scroll', schedule);
  place();
  return { schedule, stop };
}

function RowPropertyMenu({ name, onDuplicate }: { name: string; onDuplicate: () => Promise<unknown> }) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const position = useRef<ReturnType<typeof watchSettingsPosition>>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const label = t('dbx.row.propertyActions', { name });

  useEffect(() => () => position.current?.stop(), []);

  const toggleMenu = (event: MouseEvent<HTMLButtonElement>) => {
    const popover = menu.current;
    if (!popover) return;
    event.preventDefault();
    if (popover.matches(':popover-open')) {
      popover.hidePopover();
      return;
    }
    position.current?.stop();
    popover.showPopover();
    position.current = watchSettingsPosition(popover, event.currentTarget, null, 'start');
    if (popover.matches(':popover-open')) popover.querySelector('button')?.focus({ preventScroll: true });
  };

  const duplicate = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onDuplicate();
      if (menu.current?.matches(':popover-open')) {
        menu.current.hidePopover();
        trigger.current?.focus({ preventScroll: true });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.property.duplicateFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" className="qdb-row-property-name" ref={trigger}
        aria-label={label} aria-haspopup="dialog" popoverTarget={id} onClick={toggleMenu}>
        {name}
      </button>
      <div ref={menu} id={id} className="qdb-row-property-menu" popover="auto" role="dialog" aria-label={label}
        onToggle={({ currentTarget }) => {
          if (currentTarget.matches(':popover-open')) return;
          position.current?.stop();
          position.current = null;
        }}>
        <button type="button" disabled={busy} onClick={() => void duplicate()}>
          <Copy size={14} aria-hidden="true" /> {t('dbx.property.duplicate')}
        </button>
        {error && <p className="qdb-row-error" role="alert">{error}</p>}
      </div>
    </>
  );
}

function PinnedPropertyHeader({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const section = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ overflow: false, previous: false, next: false });
  useLayoutEffect(() => {
    const container = section.current;
    const clip = viewport.current;
    const content = track.current;
    if (!container || !clip || !content) return;
    const update = () => {
      const overflow = content.scrollWidth > container.clientWidth + 1;
      const previous = clip.scrollLeft > 1;
      const next = clip.scrollLeft + clip.clientWidth < clip.scrollWidth - 1;
      setScroll((current) => current.overflow === overflow && current.previous === previous && current.next === next
        ? current : { overflow, previous, next });
    };
    const observer = new ResizeObserver(update);
    observer.observe(container);
    observer.observe(clip);
    observer.observe(content);
    clip.addEventListener('scroll', update, { passive: true });
    update();
    return () => {
      observer.disconnect();
      clip.removeEventListener('scroll', update);
    };
  }, []);
  const scrollBy = (direction: -1 | 1) => {
    const clip = viewport.current;
    if (clip) clip.scrollBy({ left: direction * Math.max(80, clip.clientWidth - 24) });
  };
  return (
    <section
      ref={section}
      className="qdb-row-pinned-properties"
      data-row-pinned-properties=""
      aria-label={t('dbx.row.pinnedProperties')}
    >
      <div ref={viewport} className="qdb-row-pinned-viewport" tabIndex={scroll.overflow ? 0 : undefined}>
        <div ref={track} className="qdb-row-pinned-track">{children}</div>
      </div>
      {scroll.overflow && (
        <div className="qdb-row-pinned-nav">
          <button
            type="button"
            className="qdb-row-property-step"
            data-row-pinned-scroll="previous"
            aria-label={t('dbx.row.scrollPinnedPrevious')}
            disabled={!scroll.previous}
            onClick={() => scrollBy(-1)}
          >
            <ChevronLeft size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="qdb-row-property-step"
            data-row-pinned-scroll="next"
            aria-label={t('dbx.row.scrollPinnedNext')}
            disabled={!scroll.next}
            onClick={() => scrollBy(1)}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>
      )}
    </section>
  );
}

interface LayoutProps {
  data: DbData;
  applyVisibility?: boolean;
  pinnedSlot?: HTMLDivElement | null;
  emptySettingsSlot?: HTMLDivElement | null;
  onDuplicateProperty?: (propertyId: string) => Promise<unknown>;
  onVisibilityChange?: (propertyId: string, visibility: DbRowPropertyVisibility) => Promise<unknown>;
  onPinProperty?: (propertyId: string, pinned: boolean) => Promise<unknown>;
  onMoveProperty?: (propertyId: string, targetId: string, position: MovePosition, scope?: MoveScope) => Promise<unknown>;
  onPropertySectionChange?: (operation: DbRowPropertySectionOperation) => Promise<unknown>;
  onPropertyPlacementChange?: (placement: DbRowPropertyPlacement) => Promise<unknown>;
  onPropertyModuleChange?: (operation: DbRowPropertyModuleOperation) => Promise<unknown>;
  onRowPageOptionsChange?: (patch: DbRowPageOptions) => Promise<unknown>;
  onResetRowLayout?: () => Promise<unknown>;
}

type Props = LayoutProps & (
  | {
    settingsOnly: true;
    row?: never;
    readOnly?: never;
    propertyCommentPageId?: never;
    choices?: never;
    onOpenRelatedPage?: never;
    onUpdateRelationDisplay?: never;
    onCreateRelationPage?: never;
    onChange?: never;
    onRunButton?: never;
    onUpload?: never;
    onCreateOption?: never;
    onEditStatusProperty?: never;
    onChangeOptionColor?: never;
    onRowPageWidthChange?: never;
  }
  | {
    settingsOnly?: false;
    row: DbRow;
    readOnly: boolean;
    propertyCommentPageId?: string;
    choices?: Record<string, CellChoice[]>;
    onOpenRelatedPage?: (property: DbProperty, rowId: string) => void;
    onUpdateRelationDisplay?: UpdateRelationDisplay;
    onCreateRelationPage?: CreateRelationPage;
    onChange: (propertyId: string, value: DbValue) => void | Promise<unknown>;
    onRunButton?: RunDatabaseButton;
    onUpload?: (files: File[]) => Promise<string[]>;
    onCreateOption?: (property: DbProperty, name: string) => Promise<DbOption>;
    onEditStatusProperty?: (property: DbProperty) => void;
    onChangeOptionColor?: ChangeOptionColor;
    onRowPageWidthChange?: (rowFullWidth: boolean | null) => Promise<unknown>;
  }
);

export function RowProperties({
  data,
  row,
  settingsOnly = false,
  readOnly = true,
  propertyCommentPageId,
  choices,
  onOpenRelatedPage,
  onUpdateRelationDisplay,
  onCreateRelationPage,
  onChange,
  onRunButton,
  onUpload,
  onCreateOption,
  onEditStatusProperty,
  onChangeOptionColor,
  applyVisibility = true,
  pinnedSlot,
  emptySettingsSlot,
  onDuplicateProperty,
  onVisibilityChange,
  onPinProperty,
  onMoveProperty,
  onPropertySectionChange,
  onPropertyPlacementChange,
  onPropertyModuleChange,
  onRowPageOptionsChange,
  onRowPageWidthChange,
  onResetRowLayout,
}: Props) {
  const { t } = useI18n();
  const context = useContext(RowCommentContext);
  const discussions = propertyCommentPageId && context?.pageId === propertyCommentPageId ? context : null;
  const { isSectionCollapsed, toggleSection } = useRowPropertySectionCollapse();
  const panelId = useId();
  const layoutId = row?.id ?? panelId;
  const detailsId = `${panelId}-details`;
  const fieldsRoot = useRef<HTMLDivElement>(null);
  const reveal = useRef<HTMLButtonElement>(null);
  const visibilityTrigger = useRef<HTMLButtonElement>(null);
  const settingsPopover = useRef<HTMLDivElement>(null);
  const settingsPosition = useRef<ReturnType<typeof watchSettingsPosition>>(null);
  const resetTrigger = useRef<HTMLButtonElement>(null);
  const resetCancel = useRef<HTMLButtonElement>(null);
  const resetFocus = useRef<'cancel' | 'return'>(null);
  const detailsTrigger = useRef<HTMLButtonElement>(null);
  const detailsClose = useRef<HTMLButtonElement>(null);
  const lastFieldFocus = useRef<FieldFocus>(null);
  const pendingFocus = useRef<(FieldFocus & { hidden: boolean })>(null);
  const moveFocus = useRef<(MoveSource & PropertyMove)>(null);
  const dragSource = useRef<MoveSource>(null);
  const pinFocus = useRef<{ rowId: string; propertyId: string; pinned: boolean; button: HTMLButtonElement }>(null);
  const moduleFocus = useRef<{ rowId: string; propertyId: string; control: HTMLElement }>(null);
  const [revealedRowId, setRevealedRowId] = useState<string>();
  const [saving, setSaving] = useState<{ propertyId: string; visibility: DbRowPropertyVisibility }>();
  const [moving, setMoving] = useState(false);
  const [pinning, setPinning] = useState<string>();
  const [savingSection, setSavingSection] = useState(false);
  const [savingPlacement, setSavingPlacement] = useState<DbRowPropertyPlacement>();
  const [savingModule, setSavingModule] = useState<DbRowPropertyModuleOperation>();
  const [savingPageSetting, setSavingPageSetting] = useState<PageSettingChange>();
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [detailsRowId, setDetailsRowId] = useState<string>();
  const [newSectionName, setNewSectionName] = useState('');
  const [sectionNames, setSectionNames] = useState<Record<string, string>>({});
  const [dropTarget, setDropTarget] = useState<{
    propertyId: string;
    surface: PropertySurface;
    position: MovePosition;
  }>();
  const [saveError, setSaveError] = useState<{ surface: PropertySurface; message: string }>();
  const expanded = revealedRowId === layoutId;
  const propertyIds = databaseRowPropertyOrder(applyVisibility ? data : { schema: data.schema });
  const validIds = new Set(propertyIds);
  const pinnedIds = applyVisibility
    ? [...new Set(data.rowPinnedProperties)].filter((id) => validIds.has(id)).slice(0, MAX_ROW_PINNED_PROPERTIES)
    : [];
  const pinnedSet = new Set(pinnedIds);
  const byId = new Map(data.schema.properties.map((property) => [property.id, property]));
  const fields: Field[] = propertyIds.flatMap((id) => {
    const property = byId.get(id);
    if (!property) return [];
    const value = row ? rowValue(data, row, property) : null;
    const visibility = (applyVisibility ? data.rowPropertyVisibility?.[property.id] : undefined) ?? 'show';
    const error = row ? data.errors?.[row.id]?.[property.id] : undefined;
    const hidden = !!row && (
      visibility === 'hide' || (visibility === 'hideIfEmpty' && !hasPropertyValue(property, value, error))
    );
    return [{ property, value, visibility, error, hidden }];
  });
  const fieldById = new Map(fields.map((field) => [field.property.id, field]));
  const modules = new Map((applyVisibility ? data.rowPropertyModules : undefined)?.flatMap(({ propertyId, area }) =>
    pinnedSet.has(propertyId) || !fieldById.has(propertyId) ? [] : [[propertyId, area] as const]));
  const moduleFields: Record<DbRowPropertyPlacement, Field[]> = { main: [], details: [] };
  for (const [propertyId, area] of modules) {
    const field = fieldById.get(propertyId);
    if (field) moduleFields[area].push(field);
  }
  const pinnedFields = pinnedIds.flatMap((id) => {
    const field = fieldById.get(id);
    return field ? [field] : [];
  });
  const regularFields = fields.filter(({ property }) => !pinnedSet.has(property.id) && !modules.has(property.id));
  const regularIds = regularFields.map(({ property }) => property.id);
  const sections = (applyVisibility ? data.rowPropertySections : undefined) ?? [];
  const groupedIds = new Set<string>();
  const sectionGroups: SectionGroup[] = sections.map((section) => ({
    section,
    fields: section.propertyIds.flatMap((id) => {
      const field = fieldById.get(id);
      if (!field || pinnedSet.has(id) || modules.has(id) || groupedIds.has(id)) return [];
      groupedIds.add(id);
      return [field];
    }),
  }));
  sectionGroups.at(-1)?.fields.push(...regularFields.filter(({ property }) => !groupedIds.has(property.id)));
  const sectionByProperty = new Map(sectionGroups.flatMap((group) =>
    group.fields.map(({ property }) => [property.id, group] as const)));
  const canReorder = applyVisibility && !!onMoveProperty && regularFields.length > 1;
  const canReorderPins = applyVisibility && !!onMoveProperty && pinnedFields.length > 1;
  const canPin = applyVisibility && !!onPinProperty;
  const canChangeSections = applyVisibility && !!onPropertySectionChange;
  const canChangePlacement = applyVisibility && !!onPropertyPlacementChange;
  const canChangeModules = applyVisibility && !!onPropertyModuleChange;
  const canChangePageOptions = applyVisibility && !!onRowPageOptionsChange;
  const canChangeRowWidth = applyVisibility && !settingsOnly && !!onRowPageWidthChange;
  const defaultFullWidth = data.rowPageOptions?.fullWidth === true;
  const hidePropertyIcons = data.rowPageOptions?.hidePropertyIcons === true;
  const effectiveWidth = applyVisibility && (row?.pageFullWidth ?? defaultFullWidth);
  const showPropertyIcons = applyVisibility && !hidePropertyIcons;
  const pendingDatabase = savingPageSetting?.scope === 'database' ? savingPageSetting.patch : undefined;
  const itemWidth = savingPageSetting?.scope === 'row' ? savingPageSetting.width : row?.pageFullWidth;
  const placement = applyVisibility && data.rowPropertyPlacement === 'details' ? 'details' : 'main';
  const hasRegularContent = regularFields.length > 0 || sectionGroups.length > 0;
  const hasDetails = moduleFields.details.length > 0 || (placement === 'details' && hasRegularContent);
  const detailsOpen = hasDetails && detailsRowId === layoutId;
  const canResetRowLayout = applyVisibility && !!onResetRowLayout &&
    DATABASE_ROW_LAYOUT_FIELDS.some((field) => data[field] !== undefined);
  const showPropertySettings = applyVisibility && (
    !!onVisibilityChange || canReorder || canReorderPins || canPin || canChangeSections ||
    canChangePlacement || canChangeModules || canChangePageOptions || canResetRowLayout
  );
  const showPageSettings = canChangePageOptions || canChangeRowWidth;
  const showSettings = showPropertySettings || canChangeRowWidth;
  const settingsLabel = t(showPropertySettings ? 'dbx.row.propertyVisibility' : 'dbx.row.pageSettings');
  const busy = moving || !!saving || !!pinning || savingSection || !!savingPlacement ||
    !!savingModule || !!savingPageSetting || resetting;
  const isSettingsOpen = (element: HTMLDivElement | null) => !!element &&
    (settingsOnly ? !!element.getClientRects().length : element.matches(':popover-open'));
  const closeDetails = useCallback(() => {
    setDetailsRowId(undefined);
    detailsTrigger.current?.focus();
  }, []);
  useLayoutEffect(() => {
    if (detailsOpen) detailsClose.current?.focus();
  }, [detailsOpen]);
  useLayoutEffect(() => {
    settingsPosition.current?.schedule();
  });
  useEffect(() => () => settingsPosition.current?.stop(), []);
  useEffect(() => {
    if (!propertyCommentPageId) return;
    let frame = 0;
    let timer = 0;
    let highlighted: HTMLElement | undefined;
    const clear = () => {
      window.clearTimeout(timer);
      if (highlighted) delete highlighted.dataset.rowPropertyCommentJump;
    };
    const onLocate = (event: Event) => {
      const detail = (event as CustomEvent<CommentLocationDetail>).detail;
      const propertyId = detail?.root.propertyId;
      if (detail?.pageId !== propertyCommentPageId || !propertyId) return;
      const selector = `.qdb-row-property[data-property-id="${CSS.escape(propertyId)}"]`;
      const locate = () => fieldsRoot.current?.querySelector<HTMLElement>(selector) ?? pinnedSlot?.querySelector<HTMLElement>(selector);
      const field = locate();
      if (!field) return;
      if (field.closest('[data-row-details-panel][hidden]')) detailsTrigger.current?.click();
      if (field.dataset.rowPropertyHidden && reveal.current?.getAttribute('aria-expanded') === 'false') reveal.current.click();
      field.closest('[data-row-property-section]')?.querySelector<HTMLButtonElement>('[data-row-section-toggle][aria-expanded="false"]')?.click();
      clear();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const visible = locate();
        if (!visible?.getClientRects().length) return;
        highlighted = visible;
        highlighted.dataset.rowPropertyCommentJump = '';
        highlighted.scrollIntoView({ block: 'center', inline: 'nearest' });
        timer = window.setTimeout(clear, 2500);
      });
    };
    document.addEventListener(COMMENT_LOCATION_EVENT, onLocate);
    return () => {
      document.removeEventListener(COMMENT_LOCATION_EVENT, onLocate);
      cancelAnimationFrame(frame);
      clear();
    };
  }, [propertyCommentPageId, pinnedSlot]);
  useEffect(() => {
    if (!detailsOpen) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        fieldsRoot.current?.closest('[hidden]') || document.querySelector(EDITING_POPUPS)) return;
      const owner = fieldsRoot.current?.closest('.qdb-row-detail,.document-page') ?? fieldsRoot.current;
      const peek = document.querySelector('.qdb-row-overlay .qdb-row-detail:not([inert])');
      if (peek && owner !== peek) return;
      if (event.target instanceof Node && event.target !== document.body && !owner?.contains(event.target)) return;
      event.preventDefault();
      closeDetails();
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [detailsOpen, closeDetails]);
  const moveScope = (surface: PropertySurface): MoveScope | undefined =>
    isPinSurface(surface) ? 'pinned' : sections.length ? 'section' : undefined;
  const orderFor = (propertyId: string, scope?: MoveScope) => {
    if (scope === 'pinned') return pinnedIds;
    if (scope === 'section') return sectionByProperty.get(propertyId)?.fields.map(({ property }) => property.id) ?? [];
    return regularIds;
  };
  const canReorderProperty = (propertyId: string, surface: PropertySurface) => {
    if (isPinSurface(surface)) return canReorderPins;
    return canReorder && (!sections.length || sectionByProperty.has(propertyId));
  };
  const canDropOn = (propertyId: string, targetId: string, scope?: MoveScope) => scope === 'section'
    ? sectionByProperty.has(propertyId) && sectionByProperty.has(targetId)
    : orderFor(propertyId, scope).includes(targetId);

  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (!pending) return;
    if (pending.rowId !== layoutId || pinnedSet.has(pending.propertyId) || modules.has(pending.propertyId)) {
      pendingFocus.current = null;
      return;
    }
    const field = fields.find(({ property }) => property.id === pending.propertyId);
    if (!field) {
      pendingFocus.current = null;
      return;
    }
    if (field.hidden !== pending.hidden) return;
    pendingFocus.current = null;
    const container = fieldsRoot.current?.querySelector<HTMLElement>(
      `[data-property-id="${CSS.escape(pending.propertyId)}"]`,
    );
    const active = document.activeElement;
    // An asynchronous edit should not take focus back after the user moves on.
    if (active && active !== document.body && active !== pending.element && !container?.contains(active))
      return;
    if (field.hidden && !expanded) {
      reveal.current?.focus({ preventScroll: true });
    } else if (!container?.contains(active)) {
      const inOpenEditor = pending.element.isConnected &&
        pending.element.closest('.qdb-cell-popover:popover-open');
      const target = container?.contains(pending.element) || inOpenEditor
        ? pending.element
        : container?.querySelector<HTMLElement>('.qdb-cell-trigger,.qdb-cell-checkbox-button,input,textarea');
      if (target !== active) target?.focus({ preventScroll: true });
    }
  });

  const isInPosition = ({ propertyId, targetId, position, scope }: PropertyMove) => {
    const ids = orderFor(propertyId, scope);
    const index = ids.indexOf(propertyId);
    const target = ids.indexOf(targetId);
    return index >= 0 && target >= 0 && index === target + (position === 'before' ? -1 : 1);
  };
  useLayoutEffect(() => {
    const pending = moveFocus.current;
    if (!pending) return;
    if (pending.rowId !== layoutId) {
      moveFocus.current = null;
      return;
    }
    if (moving && !isInPosition(pending)) return;
    moveFocus.current = null;
    const settings = inSettings(pending.surface);
    const root = settings ? settingsPopover.current
      : pending.surface === 'pinned' ? pinnedSlot ?? fieldsRoot.current : fieldsRoot.current;
    if (!root || (settings && !isSettingsOpen(root))) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== pending.control) return;
    const target = pending.control.isConnected && !pending.control.disabled
      ? pending.control
      : root.querySelector<HTMLButtonElement>(
        `[data-row-property-drag-handle="${CSS.escape(pending.propertyId)}"][data-row-property-surface="${pending.surface}"]`,
      );
    target?.focus({ preventScroll: true });
  });
  useLayoutEffect(() => {
    const pending = pinFocus.current;
    if (!pending) return;
    if (pending.rowId !== layoutId) {
      pinFocus.current = null;
      return;
    }
    if (pinning && pinnedSet.has(pending.propertyId) !== pending.pinned) return;
    pinFocus.current = null;
    const popover = settingsPopover.current;
    if (!isSettingsOpen(popover)) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== pending.button) return;
    popover?.querySelector<HTMLButtonElement>(
      `[data-row-property-pin="${CSS.escape(pending.propertyId)}"]`,
    )?.focus({ preventScroll: true });
  });
  useLayoutEffect(() => {
    const pending = moduleFocus.current;
    if (!pending || savingModule) return;
    moduleFocus.current = null;
    const popover = settingsPopover.current;
    if (pending.rowId !== layoutId || !isSettingsOpen(popover)) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== pending.control) return;
    const selector = `[data-row-property-module-placement="${CSS.escape(pending.propertyId)}"]`;
    const target = pending.control.isConnected && !pending.control.matches(':disabled')
      ? pending.control : popover?.querySelector<HTMLElement>(selector);
    target?.focus({ preventScroll: true });
  });
  useLayoutEffect(() => {
    const target = resetFocus.current;
    if (!target) return;
    resetFocus.current = null;
    const settings = settingsPopover.current;
    if (!isSettingsOpen(settings)) return;
    if (target === 'cancel') {
      resetCancel.current?.focus({ preventScroll: true });
      return;
    }
    (resetTrigger.current ?? settings?.querySelector<HTMLElement>('select:not(:disabled),button:not(:disabled),input:not(:disabled)'))
      ?.focus({ preventScroll: true });
  });

  if (!settingsOnly && !fields.length && !sections.length && !showSettings && !effectiveWidth) return null;
  const dismissReset = () => {
    resetFocus.current = 'return';
    setConfirmReset(false);
  };
  const resetRowLayout = async () => {
    if (!confirmReset || !canResetRowLayout || !onResetRowLayout || busy) return;
    setResetting(true);
    setSaveError(undefined);
    try {
      await onResetRowLayout();
      setDetailsRowId(undefined);
      setRevealedRowId(undefined);
      setNewSectionName('');
      setSectionNames({});
      dismissReset();
    } catch (cause) {
      setSaveError({
        surface: 'settings',
        message: cause instanceof Error && cause.message ? cause.message : t('dbx.row.resetLayoutSaveFailed'),
      });
    } finally {
      setResetting(false);
    }
  };
  const hiddenFields = regularFields.filter(({ hidden }) => hidden);
  const changeVisibility = async (propertyId: string, visibility: DbRowPropertyVisibility) => {
    if (!onVisibilityChange || busy) return;
    setSaving({ propertyId, visibility });
    setSaveError(undefined);
    try {
      await onVisibilityChange(propertyId, visibility);
    } catch (cause) {
      setSaveError({
        surface: 'settings',
        message: cause instanceof Error && cause.message ? cause.message : t('dbx.row.visibilitySaveFailed'),
      });
    } finally {
      setSaving(undefined);
    }
  };
  const changePlacement = async (next: DbRowPropertyPlacement) => {
    if (!canChangePlacement || !onPropertyPlacementChange || busy || next === placement) return;
    setSavingPlacement(next);
    setSaveError(undefined);
    try {
      await onPropertyPlacementChange(next);
      if (next === 'main' && !moduleFields.details.length) setDetailsRowId(undefined);
    } catch (cause) {
      setSaveError({
        surface: 'settings',
        message: cause instanceof Error && cause.message ? cause.message : t('dbx.row.placementSaveFailed'),
      });
    } finally {
      setSavingPlacement(undefined);
    }
  };
  const changeModule = async (operation: DbRowPropertyModuleOperation, control: HTMLElement) => {
    if (!canChangeModules || !onPropertyModuleChange || busy) return;
    const active = document.activeElement;
    moduleFocus.current = active === control || active === document.body
      ? { rowId: layoutId, propertyId: operation.propertyId, control }
      : null;
    setSavingModule(operation);
    setSaveError(undefined);
    try {
      await onPropertyModuleChange(operation);
      if (operation.type === 'set' && operation.area !== 'details' &&
        moduleFields.details.length === 1 && modules.get(operation.propertyId) === 'details' &&
        !(placement === 'details' && (hasRegularContent || operation.area === null))) {
        setDetailsRowId(undefined);
      }
    } catch (cause) {
      setSaveError({
        surface: 'settings',
        message: cause instanceof Error && cause.message ? cause.message : t('dbx.row.propertyModuleSaveFailed'),
      });
    } finally {
      setSavingModule(undefined);
    }
  };
  const changePageSetting = async (change: PageSettingChange) => {
    if (busy || (change.scope === 'database' ? !canChangePageOptions : !canChangeRowWidth)) return;
    setSavingPageSetting(change);
    setSaveError(undefined);
    try {
      if (change.scope === 'database') await onRowPageOptionsChange?.(change.patch);
      else await onRowPageWidthChange?.(change.width);
    } catch (cause) {
      setSaveError({
        surface: 'settings',
        message: cause instanceof Error && cause.message ? cause.message : t('dbx.row.pageOptionsSaveFailed'),
      });
    } finally {
      setSavingPageSetting(undefined);
    }
  };
  const changePin = async (propertyId: string, pin: boolean, button: HTMLButtonElement) => {
    if (!canPin || !onPinProperty || busy || (pin && pinnedIds.length >= MAX_ROW_PINNED_PROPERTIES))
      return;
    const active = document.activeElement;
    pinFocus.current = active === button || active === document.body
      ? { rowId: layoutId, propertyId, pinned: pin, button }
      : null;
    setPinning(propertyId);
    setSaveError(undefined);
    try {
      await onPinProperty(propertyId, pin);
      if (pin && modules.get(propertyId) === 'details' && moduleFields.details.length === 1 &&
        !(placement === 'details' && hasRegularContent)) setDetailsRowId(undefined);
    } catch (cause) {
      setSaveError({
        surface: 'settings',
        message: cause instanceof Error && cause.message ? cause.message : t('dbx.row.pinSaveFailed'),
      });
    } finally {
      setPinning(undefined);
    }
  };
  const changeSection = async (operation: DbRowPropertySectionOperation) => {
    if (!canChangeSections || !onPropertySectionChange || busy) return false;
    setSavingSection(true);
    setSaveError(undefined);
    try {
      await onPropertySectionChange(operation);
      return true;
    } catch (cause) {
      setSaveError({
        surface: 'settings',
        message: cause instanceof Error && cause.message ? cause.message : t('dbx.row.sectionSaveFailed'),
      });
      return false;
    } finally {
      setSavingSection(false);
    }
  };
  const addSection = async () => {
    const name = newSectionName.trim();
    if (name && await changeSection({ type: 'add', id: crypto.randomUUID(), name }))
      setNewSectionName('');
  };
  const renameSection = async (section: DbRowPropertySection) => {
    const name = sectionNames[section.id]?.trim();
    if (!name || name === section.name || !await changeSection({ type: 'rename', id: section.id, name }))
      return;
    setSectionNames((current) => {
      const next = { ...current };
      delete next[section.id];
      return next;
    });
  };
  const moveProperty = async (source: MoveSource, targetId: string, position: MovePosition) => {
    const { propertyId, surface } = source;
    const scope = moveScope(surface);
    const move = { propertyId, targetId, position, scope };
    if (!canReorderProperty(propertyId, surface) || !onMoveProperty || busy || source.rowId !== layoutId ||
      propertyId === targetId || !canDropOn(propertyId, targetId, scope) || isInPosition(move)) return;
    const active = document.activeElement;
    moveFocus.current = active === source.control || active === document.body
      ? { ...source, ...move }
      : null;
    setMoving(true);
    setSaveError(undefined);
    try {
      await onMoveProperty(propertyId, targetId, position, scope);
    } catch (cause) {
      setSaveError({
        surface: inSettings(surface) ? 'settings' : 'row',
        message: cause instanceof Error && cause.message ? cause.message : t('dbx.row.orderSaveFailed'),
      });
    } finally {
      setMoving(false);
    }
  };
  const step = (source: MoveSource, direction: -1 | 1) => {
    const ordered = orderFor(source.propertyId, moveScope(source.surface));
    const candidates = source.surface === 'row' && !expanded
      ? ordered.filter((id) => !fieldById.get(id)?.hidden)
      : ordered;
    const index = candidates.indexOf(source.propertyId);
    const adjacent = candidates[index + direction];
    if (index >= 0 && adjacent) void moveProperty(source, adjacent, direction < 0 ? 'before' : 'after');
  };
  const clearDrag = () => {
    dragSource.current = null;
    setDropTarget(undefined);
  };
  const eventPosition = (event: DragEvent<HTMLElement>, surface: PropertySurface): MovePosition => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (surface === 'pinned') return event.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
    return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
  };
  const dropProps = (propertyId: string, surface: PropertySurface) => ({
    'data-order-insert': dropTarget?.propertyId === propertyId && dropTarget.surface === surface
      ? dropTarget.position
      : undefined,
    onDragOver: (event: DragEvent<HTMLElement>) => {
      const source = dragSource.current;
      if (!source || source.surface !== surface || source.rowId !== layoutId ||
        source.propertyId === propertyId || busy ||
        !canDropOn(source.propertyId, propertyId, moveScope(surface))) return;
      const position = eventPosition(event, surface);
      if (isInPosition({ propertyId: source.propertyId, targetId: propertyId, position, scope: moveScope(surface) })) {
        setDropTarget(undefined);
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      setDropTarget({ propertyId, surface, position });
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
        return;
      setDropTarget((target) => target?.propertyId === propertyId && target.surface === surface
        ? undefined
        : target);
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      const source = dragSource.current;
      if (!source || source.surface !== surface || event.dataTransfer.getData(PROPERTY_DRAG_TYPE) !== source.propertyId)
        return;
      event.preventDefault();
      clearDrag();
      void moveProperty(source, propertyId, eventPosition(event, surface));
    },
  });
  const renderGrip = (property: DbProperty, surface: PropertySurface) => {
    const [previous, next] = surface === 'pinned' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
    return (
    <button
      type="button"
      className="qdb-row-property-grip"
      data-row-property-drag-handle={property.id}
      data-row-property-surface={surface}
      aria-label={t('dbx.row.moveProperty', { name: property.name })}
      aria-keyshortcuts={`Alt+${previous} Alt+${next}`}
      aria-disabled={busy || undefined}
      draggable={!busy}
      onDragStart={(event) => {
        if (busy) {
          event.preventDefault();
          return;
        }
        dragSource.current = { rowId: layoutId, propertyId: property.id, surface, control: event.currentTarget };
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(PROPERTY_DRAG_TYPE, property.id);
      }}
      onDragEnd={clearDrag}
      onKeyDown={(event) => {
        if (!event.altKey || (event.key !== previous && event.key !== next)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat)
          step({ rowId: layoutId, propertyId: property.id, surface, control: event.currentTarget },
            event.key === previous ? -1 : 1);
      }}
    >
      <GripVertical size={14} aria-hidden="true" />
    </button>
    );
  };
  const renderField = ({ property, value, error, visibility, hidden }: Field, pinned = false, sectionCollapsed = false) => {
    const standalone = modules.has(property.id);
    const collapsed = sectionCollapsed || (!pinned && !standalone && hidden && !expanded);
    const surface = pinned ? 'pinned' : 'row';
    const reorderable = !standalone && canReorderProperty(property.id, surface);
    const emptyValue = (pinned || standalone) && !error && property.type !== 'checkbox' && property.type !== 'button' &&
      (value === null || value === '' || (Array.isArray(value) && !value.length));
    const roots = discussions?.propertyRoots.get(property.id);
    const canStartDiscussion = !!(discussions?.canComment && row && canCommentOnProperty(row, property, 'page'));
    const unread = roots?.some(({ id }) => discussions?.unreadThreads.has(id));
    return (
      <div
        key={`property:${property.id}`}
        className={pinned ? 'qdb-row-property qdb-row-pinned-property' : 'qdb-row-property'}
        data-property-id={property.id}
        data-row-pinned-property={pinned ? property.id : undefined}
        data-row-property-hidden={!pinned && !standalone && hidden || undefined}
        hidden={collapsed}
        {...(reorderable ? dropProps(property.id, surface) : {})}
        onFocusCapture={(event) => {
          if (event.target instanceof HTMLElement)
            lastFieldFocus.current = { rowId: layoutId, propertyId: property.id, element: event.target };
        }}
      >
        <div className="qdb-row-property-label">
          {reorderable && !collapsed && renderGrip(property, surface)}
          {showPropertyIcons && (
            <span className="qdb-row-property-icon" data-row-property-icon={property.id} aria-hidden="true">
              {propertyTypeIcon(property.type)}
            </span>
          )}
          {!collapsed && onDuplicateProperty && canDuplicateDatabaseProperty(property)
            ? <RowPropertyMenu name={property.name} onDuplicate={() => onDuplicateProperty(property.id)} />
            : <span className="qdb-row-property-name">{property.name}</span>}
        </div>
        {!collapsed && (
          <div className="qdb-row-property-value">
            <CellEditor
              property={property}
              value={value}
              error={error}
              choices={choices?.[property.id]}
              onOpenRelatedPage={onOpenRelatedPage}
              onUpdateRelationDisplay={onUpdateRelationDisplay}
              onCreateRelationPage={onCreateRelationPage && row && data.relationCreatePermissions?.[property.id]
                ? (body) => onCreateRelationPage(row.id, property.id, body) : undefined}
              showRelationLinks
              readOnly={readOnly}
              onChange={(next) => {
                const focused = lastFieldFocus.current;
                if (!pinned && !standalone && visibility === 'hideIfEmpty' && focused?.rowId === layoutId && focused.propertyId === property.id) {
                  const willHide = !hasPropertyValue(property, next, error);
                  pendingFocus.current = willHide === hidden ? null : { ...focused, hidden: willHide };
                }
                return onChange?.(property.id, next);
              }}
              onUpload={onUpload}
              onRunButton={!readOnly ? onRunButton : undefined}
              onCreateOption={onCreateOption ? (name) => onCreateOption(property, name) : undefined}
              onEditStatusProperty={onEditStatusProperty && property.type === 'status' ? () => onEditStatusProperty(property) : undefined}
              onChangeOptionColor={onChangeOptionColor}
            />
            {emptyValue && <span className="qdb-row-property-empty">{t('dbx.cell.empty')}</span>}
            {discussions && (canStartDiscussion || !!roots?.length) && (
              <button
                type="button"
                className="qdb-row-property-comment"
                data-row-property-comment={property.id}
                data-property-comment-count={roots?.length || undefined}
                aria-haspopup="dialog"
                aria-description={unread ? t('comments.unreadAvailable') : undefined}
                aria-label={t(roots?.length ? 'comments.propertyOpen' : 'comments.propertyAdd', { name: property.name, count: roots?.length ?? 0 })}
                onClick={() => discussions.openProperty(property.id, property.name, canStartDiscussion)}
              >
                <MessageCircle size={14} aria-hidden="true" />
                {!!roots?.length && <span aria-hidden="true">{roots.length}</span>}
                {unread && <span className="comment-unread-dot" aria-hidden="true" />}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };
  const renderModules = (area: DbRowPropertyPlacement) => moduleFields[area].length > 0 && (
    <div className="qdb-row-property-modules">
      {moduleFields[area].map((field) => (
        <section
          key={field.property.id}
          className="qdb-row-property-module"
          data-row-property-module={field.property.id}
          data-row-property-module-area={area}
          aria-label={field.property.name}
        >
          {renderField(field)}
        </section>
      ))}
    </div>
  );
  const rows = sectionGroups.length ? sectionGroups.map(({ section, fields: members }) => {
    const collapsed = isSectionCollapsed(section.id);
    const bodyId = `${panelId}-section-${section.id}`;
    return (
      <section
        key={section.id}
        className="qdb-row-property-section"
        data-row-property-section={section.id}
        aria-label={section.name}
      >
        <button
          type="button"
          className="qdb-row-section-toggle"
          data-row-section-toggle={section.id}
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          onClick={() => toggleSection(section.id)}
        >
          {collapsed ? <ChevronRight size={15} aria-hidden="true" /> : <ChevronDown size={15} aria-hidden="true" />}
          {section.name}
        </button>
        <div id={bodyId} hidden={collapsed}>
          {members.map((field) => renderField(field, false, collapsed))}
        </div>
      </section>
    );
  }) : regularFields.map((field) => renderField(field));
  if (hiddenFields.length) {
    rows.push(
      <button
        key="hidden-properties"
        ref={reveal}
        type="button"
        className="qdb-row-hidden-properties"
        data-row-hidden-properties=""
        aria-expanded={expanded}
        onClick={() => setRevealedRowId(expanded ? undefined : layoutId)}
      >
        {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        {t(expanded ? 'dbx.row.hideHiddenProperties' : 'dbx.row.showHiddenProperties', { count: hiddenFields.length })}
      </button>,
    );
  }
  const renderSetting = ({ property, visibility }: Field, index: number, pinned: boolean) => {
    const pending = saving?.propertyId === property.id;
    const current = pending ? saving.visibility : visibility;
    const canHideIfEmpty = !AUDIT_PROPERTIES.has(property.type) || visibility === 'hideIfEmpty';
    const moduleArea = modules.get(property.id);
    const moduleOrder = moduleArea ? moduleFields[moduleArea] : [];
    const pendingModule = savingModule?.type === 'set' && savingModule.propertyId === property.id ? savingModule : undefined;
    const surface = pinned ? 'pinned-settings' : 'settings';
    const reorderable = !moduleArea && canReorderProperty(property.id, surface);
    const count = orderFor(property.id, moveScope(surface)).length;
    const section = sectionByProperty.get(property.id)?.section;
    return (
      <div
        key={property.id}
        className="qdb-row-visibility-entry"
        data-row-visibility-property={property.id}
        data-row-settings-grip={reorderable || undefined}
        {...(reorderable ? dropProps(property.id, surface) : {})}
      >
        {reorderable && renderGrip(property, surface)}
        <div className="qdb-row-settings-property-controls">
          {onVisibilityChange && !pinned && !moduleArea ? (
            <label>
              <span>{property.name}</span>
              <select
                data-row-property-visibility={property.id}
                aria-label={t('dbx.row.visibilityForProperty', { name: property.name })}
                aria-busy={pending || undefined}
                value={current}
                disabled={busy && !pending}
                onChange={(event) => void changeVisibility(property.id, event.currentTarget.value as DbRowPropertyVisibility)}
              >
                {VISIBILITIES.filter((option) => option !== 'hideIfEmpty' || canHideIfEmpty).map((option) => (
                  <option key={option} value={option}>{t(`dbx.row.visibility.${option}`)}</option>
                ))}
              </select>
            </label>
          ) : <span>{property.name}</span>}
          {canChangeSections && !pinned && section && sections.length > 1 && (
            <select
              className="qdb-row-property-section-select"
              data-row-property-section-select={property.id}
              aria-label={t('dbx.row.sectionForProperty', { name: property.name })}
              value={section.id}
              aria-disabled={busy || undefined}
              onChange={(event) => {
                const control = event.currentTarget;
                void changeSection({ type: 'assign', propertyId: property.id, sectionId: control.value }).then((changed) => {
                  if (!changed) return;
                  requestAnimationFrame(() => {
                    const popover = settingsPopover.current;
                    if (!isSettingsOpen(popover) || document.activeElement !== document.body) return;
                    popover?.querySelector<HTMLSelectElement>(
                      `[data-row-property-section-select="${CSS.escape(property.id)}"]`,
                    )?.focus({ preventScroll: true });
                  });
                });
              }}
            >
              {sections.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          )}
          {canChangeModules && (
            <select
              className="qdb-row-property-module-select"
              data-row-property-module-placement={property.id}
              aria-label={t('dbx.row.propertyModulePlacement', { name: property.name })}
              aria-busy={!!pendingModule || undefined}
              aria-disabled={busy || undefined}
              value={pendingModule ? pendingModule.area ?? 'group' : moduleArea ?? (pinned ? 'pinned' : 'group')}
              onChange={(event) => {
                const control = event.currentTarget;
                const area = control.value === 'group' ? null : control.value as DbRowPropertyPlacement;
                void changeModule({ type: 'set', propertyId: property.id, area }, control);
              }}
            >
              {pinned
                ? <option value="pinned" disabled>{t('dbx.row.pinnedProperties')}</option>
                : <option value="group">{t('dbx.row.propertyModuleGroup')}</option>}
              <option value="main">{t('dbx.row.placementMain')}</option>
              <option value="details">{t('dbx.row.placementDetails')}</option>
            </select>
          )}
        </div>
        {(canPin || (reorderable && count > 1) || (canChangeModules && moduleOrder.length > 1)) && (
          <div className="qdb-row-property-step-actions">
            {canPin && (
              <button
                type="button"
                className="qdb-row-property-step qdb-row-pin-toggle"
                data-row-property-pin={property.id}
                aria-label={t(pinned ? 'dbx.row.unpinProperty' : 'dbx.row.pinProperty', { name: property.name })}
                aria-pressed={pinned}
                aria-disabled={busy || undefined}
                aria-busy={pinning === property.id || undefined}
                disabled={!pinned && pinnedIds.length >= MAX_ROW_PINNED_PROPERTIES}
                onClick={(event) => void changePin(property.id, !pinned, event.currentTarget)}
              >
                <Pin size={14} aria-hidden="true" />
              </button>
            )}
            {canChangeModules && moduleOrder.length > 1 && (['up', 'down'] as const).map((direction) => {
              const up = direction === 'up';
              const adjacent = moduleOrder[index + (up ? -1 : 1)];
              const Icon = up ? ChevronUp : ChevronDown;
              return (
                <button
                  key={direction}
                  type="button"
                  className="qdb-row-property-step"
                  data-row-property-module-move-up={up ? property.id : undefined}
                  data-row-property-module-move-down={up ? undefined : property.id}
                  aria-label={t(up ? 'dbx.row.movePropertyUp' : 'dbx.row.movePropertyDown', { name: property.name })}
                  aria-disabled={busy || undefined}
                  disabled={!adjacent}
                  onClick={(event) => adjacent && void changeModule({
                    type: 'move',
                    propertyId: property.id,
                    targetId: adjacent.property.id,
                    position: up ? 'before' : 'after',
                  }, event.currentTarget)}
                >
                  <Icon size={14} aria-hidden="true" />
                </button>
              );
            })}
            {reorderable && count > 1 && (['up', 'down'] as const).map((direction) => {
              const up = direction === 'up';
              const Icon = up ? ChevronUp : ChevronDown;
              return (
                <button
                  key={direction}
                  type="button"
                  className="qdb-row-property-step"
                  data-row-property-move={direction}
                  aria-label={t(up ? 'dbx.row.movePropertyUp' : 'dbx.row.movePropertyDown', { name: property.name })}
                  aria-disabled={busy || undefined}
                  disabled={up ? index === 0 : index === count - 1}
                  onClick={(event) => step({
                    rowId: layoutId,
                    propertyId: property.id,
                    surface,
                    control: event.currentTarget,
                  }, up ? -1 : 1)}
                >
                  <Icon size={14} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  };
  const renderSectionSetting = ({ section, fields: members }: SectionGroup, index: number) => {
    const name = sectionNames[section.id] ?? section.name;
    return (
      <section key={section.id} className="qdb-row-section-setting" data-row-section-setting={section.id}>
        {canChangeSections ? (
          <div className="qdb-row-section-setting-actions">
            <input
              type="text"
              data-row-section-name={section.id}
              aria-label={t('dbx.row.sectionName')}
              value={name}
              maxLength={100}
              readOnly={busy}
              onChange={(event) => setSectionNames((current) => ({ ...current, [section.id]: event.target.value }))}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                event.preventDefault();
                void renameSection(section);
              }}
            />
            <button
              type="button"
              className="qdb-row-property-step"
              data-row-section-rename={section.id}
              aria-label={t('dbx.row.renameSection', { name: section.name })}
              disabled={busy || !name.trim() || name.trim() === section.name}
              onClick={() => void renameSection(section)}
            >
              <Check size={14} aria-hidden="true" />
            </button>
            {(['up', 'down'] as const).map((direction) => {
              const up = direction === 'up';
              const target = sections[index + (up ? -1 : 1)];
              const Icon = up ? ChevronUp : ChevronDown;
              return (
                <button
                  key={direction}
                  type="button"
                  className="qdb-row-property-step"
                  data-row-section-move={direction}
                  aria-label={t(up ? 'dbx.row.moveSectionUp' : 'dbx.row.moveSectionDown', { name: section.name })}
                  disabled={busy || !target}
                  onClick={() => target && void changeSection({
                    type: 'move', id: section.id, targetId: target.id, position: up ? 'before' : 'after',
                  })}
                >
                  <Icon size={14} aria-hidden="true" />
                </button>
              );
            })}
            <button
              type="button"
              className="qdb-row-property-step"
              data-row-section-delete={section.id}
              aria-label={t('dbx.row.deleteSection', { name: section.name })}
              disabled={busy}
              onClick={() => void changeSection({ type: 'delete', id: section.id })}
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          </div>
        ) : <h4>{section.name}</h4>}
        {members.map((field, index) => renderSetting(field, index, false))}
      </section>
    );
  };
  const propertyContent = (
    <>
      {rows}
      {saveError?.surface === 'row' && (
        <p className="qdb-row-visibility-error" role="alert">{saveError.message}</p>
      )}
    </>
  );
  const settingsContent = (
    <>
      {canChangePlacement && (
        <label className="qdb-row-property-placement-setting">
          <span>{t('dbx.row.propertyPlacement')}</span>
          <select
            data-row-property-placement=""
            aria-label={t('dbx.row.propertyPlacement')}
            aria-busy={!!savingPlacement || undefined}
            disabled={busy && !savingPlacement}
            value={savingPlacement ?? placement}
            onChange={(event) => void changePlacement(event.currentTarget.value as DbRowPropertyPlacement)}
          >
            <option value="main">{t('dbx.row.placementMain')}</option>
            <option value="details">{t('dbx.row.placementDetails')}</option>
          </select>
        </label>
      )}
      {showPageSettings && (
        <section className="qdb-row-page-settings" data-row-page-settings="" aria-label={t('dbx.row.pageSettings')}>
          {showPropertySettings && <h4>{t('dbx.row.pageSettings')}</h4>}
          {canChangePageOptions && (
            <>
              <label>
                <span>{t('dbx.row.defaultFullWidth')}</span>
                <input
                  type="checkbox"
                  data-row-page-full-width-default=""
                  checked={pendingDatabase?.fullWidth ?? defaultFullWidth}
                  disabled={busy && savingPageSetting?.scope !== 'database'}
                  onChange={(event) => void changePageSetting({
                    scope: 'database', patch: { fullWidth: event.currentTarget.checked },
                  })}
                />
              </label>
              <label>
                <span>{t('dbx.row.propertyIcons')}</span>
                <input
                  type="checkbox"
                  data-row-page-property-icons=""
                  checked={!(pendingDatabase?.hidePropertyIcons ?? hidePropertyIcons)}
                  disabled={busy && savingPageSetting?.scope !== 'database'}
                  onChange={(event) => void changePageSetting({
                    scope: 'database', patch: { hidePropertyIcons: !event.currentTarget.checked },
                  })}
                />
              </label>
              <label>
                <span>{t('dbx.row.pageDiscussions')}</span>
                <input
                  type="checkbox"
                  data-row-page-discussions=""
                  checked={(pendingDatabase?.pageDiscussions ?? data.rowPageOptions?.pageDiscussions) !== false}
                  disabled={busy && savingPageSetting?.scope !== 'database'}
                  onChange={(event) => void changePageSetting({
                    scope: 'database', patch: { pageDiscussions: event.currentTarget.checked },
                  })}
                />
              </label>
              <label>
                <span>{t('dbx.row.inlineComments')}</span>
                <select
                  data-row-inline-comments=""
                  value={pendingDatabase?.inlineComments ?? data.rowPageOptions?.inlineComments ?? 'default'}
                  disabled={busy && savingPageSetting?.scope !== 'database'}
                  onChange={(event) => void changePageSetting({
                    scope: 'database',
                    patch: { inlineComments: event.currentTarget.value === 'minimal' ? 'minimal' : 'default' },
                  })}
                >
                  <option value="default">{t('dbx.row.inlineCommentsDefault')}</option>
                  <option value="minimal">{t('dbx.row.inlineCommentsMinimal')}</option>
                </select>
              </label>
            </>
          )}
          {canChangeRowWidth && (
            <label>
              <span>{t('dbx.row.pageWidth')}</span>
              <select
                data-row-page-width=""
                value={itemWidth == null ? 'inherit' : itemWidth ? 'full' : 'standard'}
                disabled={busy && savingPageSetting?.scope !== 'row'}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  void changePageSetting({ scope: 'row', width: value === 'inherit' ? null : value === 'full' });
                }}
              >
                <option value="inherit">{t('dbx.row.widthInherit')}</option>
                <option value="standard">{t('dbx.row.widthStandard')}</option>
                <option value="full">{t('dbx.row.widthFull')}</option>
              </select>
            </label>
          )}
        </section>
      )}
      {pinnedFields.length > 0 && (
        <section data-row-pinned-settings="" aria-label={t('dbx.row.pinnedProperties')}>
          <h4>{t('dbx.row.pinnedProperties')}</h4>
          {pinnedFields.map((field, index) => renderSetting(field, index, true))}
        </section>
      )}
      {(['main', 'details'] as const).map((area) => moduleFields[area].length > 0 && (
        <section key={area} data-row-property-module-settings={area}>
          <h4>{t(area === 'main' ? 'dbx.row.placementMain' : 'dbx.row.placementDetails')}</h4>
          {moduleFields[area].map((field, index) => renderSetting(field, index, false))}
        </section>
      ))}
      {!sectionGroups.length && regularFields.length > 0 && (
        <section data-row-unpinned-settings="">
          {pinnedFields.length > 0 && <h4>{t('dbx.row.unpinnedProperties')}</h4>}
          {regularFields.map((field, index) => renderSetting(field, index, false))}
        </section>
      )}
      {(canChangeSections || sectionGroups.length > 0) && (
        <section className="qdb-row-section-settings" data-row-section-settings="">
          <h4>{t('dbx.row.propertySections')}</h4>
          {sectionGroups.map(renderSectionSetting)}
          {canChangeSections && (
            <div className="qdb-row-section-setting-actions qdb-row-section-create">
              <input
                type="text"
                data-row-section-new-name=""
                aria-label={t('dbx.row.sectionName')}
                placeholder={t('dbx.row.sectionName')}
                value={newSectionName}
                maxLength={100}
                readOnly={busy}
                onChange={(event) => setNewSectionName(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  void addSection();
                }}
              />
              <button
                type="button"
                className="qdb-row-visibility-action"
                data-row-section-add=""
                disabled={busy || !newSectionName.trim()}
                onClick={() => void addSection()}
              >
                <Plus size={14} aria-hidden="true" />
                {t('dbx.row.addSection')}
              </button>
            </div>
          )}
        </section>
      )}
      {canPin && pinnedIds.length >= MAX_ROW_PINNED_PROPERTIES && (
        <p className="qdb-row-pin-limit">{t('dbx.row.pinLimit', { count: MAX_ROW_PINNED_PROPERTIES })}</p>
      )}
      {canResetRowLayout && (
        <div className="qdb-row-layout-reset">
          {confirmReset ? (
            <>
              <p id={`${panelId}-reset-confirm`}>{t('dbx.row.resetLayoutConfirm')}</p>
              <div className="qdb-row-layout-reset-actions">
                <button
                  ref={resetCancel}
                  type="button"
                  className="qdb-row-visibility-action"
                  data-row-reset-layout-cancel=""
                  disabled={resetting}
                  onClick={dismissReset}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className="qdb-row-visibility-action qdb-row-layout-reset-confirm"
                  data-row-reset-layout-confirm=""
                  aria-describedby={`${panelId}-reset-confirm`}
                  aria-busy={resetting || undefined}
                  disabled={busy}
                  onClick={() => void resetRowLayout()}
                >
                  {t('dbx.row.resetLayout')}
                </button>
              </div>
            </>
          ) : (
            <button
              ref={resetTrigger}
              type="button"
              className="qdb-row-visibility-action"
              data-row-reset-layout=""
              disabled={busy}
              onClick={() => {
                resetFocus.current = 'cancel';
                setConfirmReset(true);
                setSaveError(undefined);
              }}
            >
              <RotateCcw size={14} aria-hidden="true" />
              {t('dbx.row.resetLayout')}
            </button>
          )}
        </div>
      )}
      {saveError?.surface === 'settings' && (
        <p className="qdb-row-visibility-error" role="alert">{saveError.message}</p>
      )}
    </>
  );
  const reordersProperties = canReorder || canReorderPins || canPin || canChangeSections;
  if (settingsOnly) {
    return (
      <div
        ref={settingsPopover}
        className="qdb-row-layout-settings"
        data-row-layout-settings-only=""
        data-row-property-reorderable={reordersProperties || undefined}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || !confirmReset || resetting) return;
          event.stopPropagation();
          event.preventDefault();
          dismissReset();
        }}
      >
        {settingsContent}
      </div>
    );
  }
  const pinned = pinnedFields.length > 0 && (
    <PinnedPropertyHeader>{pinnedFields.map((field) => renderField(field, true))}</PinnedPropertyHeader>
  );
  const compactSettings = showSettings && !hasRegularContent && !pinnedFields.length &&
    !moduleFields.main.length && !hasDetails ? emptySettingsSlot : null;
  const toolbar = showSettings || hasDetails ? (
    <div className="qdb-row-visibility-toolbar" data-row-details-placement={hasDetails || undefined}>
      {hasDetails && (
        <button
          ref={detailsTrigger}
          type="button"
          className="qdb-row-visibility-action qdb-row-details-toggle"
          data-row-details-toggle=""
          aria-expanded={detailsOpen}
          aria-controls={detailsId}
          onClick={() => detailsOpen ? closeDetails() : setDetailsRowId(layoutId)}
        >
          <PanelRight size={14} aria-hidden="true" />
          {t('dbx.row.viewDetails')}
        </button>
      )}
      {showSettings && <>
      <button
        ref={visibilityTrigger}
        type="button"
        className="qdb-row-visibility-action"
        data-row-visibility-action={showPropertySettings ? '' : undefined}
        data-row-page-settings-action={showPageSettings ? '' : undefined}
        popoverTarget={panelId}
        aria-haspopup="dialog"
      >
        <Eye size={14} aria-hidden="true" />
        {settingsLabel}
      </button>
      <div
        ref={settingsPopover}
        id={panelId}
        className="qdb-row-visibility-popover qdb-row-layout-settings"
        data-row-visibility-popover=""
        data-row-property-reorderable={reordersProperties || undefined}
        popover="auto"
        role="dialog"
        aria-label={showPropertySettings ? t('dbx.row.databasePropertyVisibility') : settingsLabel}
        onToggle={(event) => {
          const popover = event.currentTarget;
          settingsPosition.current?.stop();
          settingsPosition.current = null;
          if (event.newState !== 'open') {
            setConfirmReset(false);
            return;
          }
          if (!visibilityTrigger.current || !popover.matches(':popover-open')) return;
          settingsPosition.current = watchSettingsPosition(popover, visibilityTrigger.current, fieldsRoot.current);
          if (!popover.matches(':popover-open')) return;
          (popover.querySelector<HTMLSelectElement>('select:not(:disabled)') ??
            popover.querySelector<HTMLElement>('[data-row-page-full-width-default],[data-row-property-drag-handle],[data-row-property-pin]:not(:disabled),[data-row-section-new-name]'))
            ?.focus({ preventScroll: true });
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
          event.stopPropagation();
          event.preventDefault();
          if (confirmReset && !resetting) {
            dismissReset();
            return;
          }
          event.currentTarget.hidePopover();
          visibilityTrigger.current?.focus({ preventScroll: true });
        }}
      >
        <h3>{showPropertySettings ? t('dbx.row.databasePropertyVisibility') : settingsLabel}</h3>
        {settingsContent}
      </div>
      </>}
    </div>
  ) : null;
  return (
    <div
      ref={fieldsRoot}
      className="qdb-row-properties"
      aria-label={t('dbx.row.properties')}
      data-row-details-open={detailsOpen || undefined}
      data-row-full-width={effectiveWidth ? '' : undefined}
    >
      {pinnedSlot ? createPortal(pinned, pinnedSlot) : pinnedSlot === undefined && pinned}
      {compactSettings ? createPortal(toolbar, compactSettings) : toolbar}
      {placement === 'main' && propertyContent}
      {renderModules('main')}
      {hasDetails && (
        <aside
          id={detailsId}
          className="qdb-row-details-panel"
          data-row-details-panel=""
          aria-labelledby={`${detailsId}-title`}
          hidden={!detailsOpen}
        >
          {detailsOpen && (
            <>
              <header className="qdb-row-details-heading">
                <h3 id={`${detailsId}-title`}>{t('dbx.row.detailsTitle')}</h3>
                <button
                  ref={detailsClose}
                  type="button"
                  className="qdb-row-property-step"
                  data-row-details-close=""
                  aria-label={t('dbx.row.closeDetails')}
                  onClick={closeDetails}
                >
                  <X size={15} aria-hidden="true" />
                </button>
              </header>
              <div className="qdb-row-details-body">
                {placement === 'details' && propertyContent}
                {renderModules('details')}
              </div>
            </>
          )}
        </aside>
      )}
    </div>
  );
}
