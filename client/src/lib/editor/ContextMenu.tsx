/**
 * ContextMenu - Right-click menu for block operations.
 *
 * Provides block type conversion, color changes, duplication,
 * and deletion. Includes submenus for block types and colors.
 */
import { useState, useEffect, useRef } from 'react';
import { useEditorContext, type ContextMenuState } from './EditorContext';
import type { BlockType, BlockProps } from './types';
import { flattenBlocks } from './utils';
import { fetchLinkedDatabaseView } from '../api';
import {
  Type,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  List,
  ListOrdered,
  ListChecks,
  ListCollapse,
  Code,
  TextQuote,
  Sigma,
  Globe,
  FileText,
  Table2,
} from 'lucide-react';
import { rememberColor, TEXT_COLORS, BG_COLORS, COLOR_MAP, BG_COLOR_MAP } from './colors';
import { useI18n } from '../../i18n';

/** Common icon properties for consistency. */
const ICON_PROPS = { size: 18, strokeWidth: 1.75 } as const;

/** Available block types with icons and labels. */
const BLOCK_TYPES: {
  type: BlockType;
  labelKey: string;
  props?: Partial<BlockProps>;
  icon: React.ReactNode;
}[] = [
  { type: 'paragraph', labelKey: 'block.paragraph', icon: <Type {...ICON_PROPS} /> },
  {
    type: 'heading',
    labelKey: 'block.heading1',
    props: { level: 1 },
    icon: <Heading1 {...ICON_PROPS} />,
  },
  {
    type: 'heading',
    labelKey: 'block.heading2',
    props: { level: 2 },
    icon: <Heading2 {...ICON_PROPS} />,
  },
  {
    type: 'heading',
    labelKey: 'block.heading3',
    props: { level: 3 },
    icon: <Heading3 {...ICON_PROPS} />,
  },
  {
    type: 'heading',
    labelKey: 'block.heading4',
    props: { level: 4 },
    icon: <Heading4 {...ICON_PROPS} />,
  },
  { type: 'bulletListItem', labelKey: 'block.bulletListItem', icon: <List {...ICON_PROPS} /> },
  {
    type: 'numberedListItem',
    labelKey: 'block.numberedListItem',
    icon: <ListOrdered {...ICON_PROPS} />,
  },
  { type: 'checkListItem', labelKey: 'block.checkListItem', icon: <ListChecks {...ICON_PROPS} /> },
  { type: 'codeBlock', labelKey: 'block.codeBlock', icon: <Code {...ICON_PROPS} /> },
  { type: 'toggle', labelKey: 'block.toggle', icon: <ListCollapse {...ICON_PROPS} /> },
  { type: 'quote', labelKey: 'block.quote', icon: <TextQuote {...ICON_PROPS} /> },
  { type: 'mathBlock', labelKey: 'block.mathBlock', icon: <Sigma {...ICON_PROPS} /> },
  { type: 'urlEmbed', labelKey: 'block.urlEmbed', icon: <Globe {...ICON_PROPS} /> },
];

/**
 * Renders the block context menu with submenus.
 *
 * Features:
 * - Turn Into: Convert block to different type
 * - Colors: Change text and background colors
 * - Duplicate: Clone the block
 * - Delete: Remove the block
 *
 * @returns Context menu overlay or null when closed
 */
export function ContextMenu() {
  const { t } = useI18n();
  const { state, dispatch, contextMenu: menu, closeContextMenu: onClose } = useEditorContext();
  const [submenu, setSubmenu] = useState<{ menu: ContextMenuState; type: 'turnInto' | 'colors' }>();
  const [displayAccess, setDisplayAccess] = useState<{ menu: ContextMenuState; linkId: string }>();
  const menuRef = useRef<HTMLDivElement>(null);
  const block = menu && flattenBlocks(state.blocks).find(({ id }) => id === menu.blockId);
  const database = block && block.type === 'linkedDatabase' ? block : undefined;
  const linkId = database?.props.linkedViewId;
  const sub = submenu?.menu === menu ? submenu?.type : null;
  const setSub = (type: 'turnInto' | 'colors' | null) => setSubmenu(type && menu ? { menu, type } : undefined);

  useEffect(() => {
    if (!menu) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [menu, onClose]);

  useEffect(() => {
    if (!menu || !linkId) return;
    const controller = new AbortController();
    void fetchLinkedDatabaseView(linkId, controller.signal).then(({ canConfigure, data }) => {
      if (!controller.signal.aborted && canConfigure && (data.permission === 'edit' || data.permission === 'full'))
        setDisplayAccess({ menu, linkId });
    }).catch(() => {});
    return () => controller.abort();
  }, [menu, linkId]);

  if (!menu) return null;

  const { blockId, x, y } = menu;
  const displayAsPage = database?.props.linkedDisplay === 'page';
  const canChangeDisplay = displayAccess?.menu === menu && displayAccess.linkId === linkId;

  const changeDatabaseDisplay = () => {
    dispatch({
      type: 'UPDATE_BLOCK_PROPS',
      id: blockId,
      props: { linkedDisplay: displayAsPage ? undefined : 'page' },
    });
    onClose();
  };

  const handleTurnInto = (type: BlockType, props?: Partial<BlockProps>) => {
    dispatch({ type: 'TURN_INTO', id: blockId, blockType: type, props });
    onClose();
  };

  const handleTextColor = (color: string) => {
    rememberColor('textColor', color);
    dispatch({ type: 'UPDATE_BLOCK_PROPS', id: blockId, props: { textColor: color as BlockProps['textColor'] } });
    onClose();
  };

  const handleBgColor = (color: string) => {
    rememberColor('backgroundColor', color);
    dispatch({ type: 'UPDATE_BLOCK_PROPS', id: blockId, props: { backgroundColor: color as BlockProps['backgroundColor'] } });
    onClose();
  };

  const handleDuplicate = () => {
    dispatch({ type: 'DUPLICATE_BLOCK', id: blockId });
    onClose();
  };

  const handleDelete = () => {
    dispatch({ type: 'DELETE_BLOCK', id: blockId });
    onClose();
  };

  return (
    <div ref={menuRef} className="quilt-context-menu" style={{ top: y, left: x }}>
      {database ? canChangeDisplay && (
        <button
          type="button"
          className="quilt-menu-item quilt-menu-button"
          onMouseEnter={() => setSub(null)}
          onFocus={() => setSub(null)}
          onClick={changeDatabaseDisplay}
        >
          {displayAsPage ? <Table2 {...ICON_PROPS} /> : <FileText {...ICON_PROPS} />}
          <span>{t(displayAsPage ? 'contextMenu.databaseInline' : 'contextMenu.databasePage')}</span>
        </button>
      ) : (
        <div className="quilt-menu-item has-sub" onMouseEnter={() => setSub('turnInto')}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
            <path
              d="M12.5 5.5H5M12.5 5.5L10 3M12.5 5.5L10 8"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M3.5 10.5H11M3.5 10.5L6 8M3.5 10.5L6 13"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>{t('contextMenu.convert')}</span>
          <span className="quilt-menu-arrow">›</span>
        </div>
      )}

      {/* Colors */}
      <div className="quilt-menu-item has-sub" onMouseEnter={() => setSub('colors')}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.25" />
          <path d="M8 2.5v11M2.5 8h11" stroke="currentColor" strokeWidth="1.25" />
        </svg>
        <span>{t('contextMenu.colors')}</span>
        <span className="quilt-menu-arrow">›</span>
      </div>

      <div className="quilt-menu-divider" />

      {/* Duplicate */}
      <div className="quilt-menu-item" onClick={handleDuplicate} onMouseEnter={() => setSub(null)}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <rect
            x="5"
            y="5"
            width="8"
            height="8"
            rx="1.5"
            stroke="currentColor"
            strokeWidth="1.25"
          />
          <path
            d="M11 3H4.5A1.5 1.5 0 003 4.5V11"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
        <span>{t('contextMenu.duplicate')}</span>
      </div>

      {/* Delete */}
      <div
        className="quilt-menu-item danger"
        onClick={handleDelete}
        onMouseEnter={() => setSub(null)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path d="M2.5 4.5h11" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
          <path
            d="M6.5 2.5h3a1 1 0 011 1v1h-5v-1a1 1 0 011-1z"
            stroke="currentColor"
            strokeWidth="1.25"
          />
          <path
            d="M4 4.5l.5 8.5a1 1 0 001 1h5a1 1 0 001-1l.5-8.5"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M6.5 7v4M9.5 7v4"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
        <span>{t('contextMenu.delete')}</span>
      </div>

      {/* Submenu: Turn Into */}
      {!database && sub === 'turnInto' && (
        <div className="quilt-submenu" style={{ top: 0 }}>
          {BLOCK_TYPES.map((item) => (
            <div
              key={item.labelKey}
              className="quilt-menu-item"
              onClick={() => handleTurnInto(item.type, item.props)}
            >
              {item.icon}
              <span>{t(item.labelKey)}</span>
            </div>
          ))}
        </div>
      )}

      {/* Submenu: Colors */}
      {sub === 'colors' && (
        <div className="quilt-submenu quilt-color-submenu" style={{ top: 0 }}>
          <div className="quilt-menu-section-label">{t('contextMenu.textColors')}</div>
          {TEXT_COLORS.map((c) => (
            <div
              key={'t-' + c.value}
              className="quilt-menu-item"
              onClick={() => handleTextColor(c.value)}
            >
              <span className="quilt-color-swatch" style={{ color: COLOR_MAP[c.value] }}>
                A
              </span>
              <span>{t(c.labelKey)}</span>
            </div>
          ))}
          <div className="quilt-menu-section-label" style={{ marginTop: 4 }}>
            {t('contextMenu.backgroundColors')}
          </div>
          {BG_COLORS.map((c) => (
            <div
              key={'b-' + c.value}
              className="quilt-menu-item"
              onClick={() => handleBgColor(c.value)}
            >
              <span
                className="quilt-color-swatch-bg"
                style={{
                  background: BG_COLOR_MAP[c.value],
                  border: c.value === 'default' ? '1px solid var(--border-color, #ddd)' : 'none',
                }}
              />
              <span>{t(c.labelKey)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export { BLOCK_TYPES };
