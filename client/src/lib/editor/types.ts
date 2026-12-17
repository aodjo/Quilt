import type { ReactNode } from 'react';
import type { DatabaseBlockMode } from '../../../../worker/src/lib/database-block';
import type { CollaborationClient } from './collaboration';
import type { Block } from './block-types';
export type * from './block-types';

/**
 * Type definitions for the block editor.
 *
 * Defines the structure of blocks, inline content, styling,
 * and component props used throughout the editor.
 */

/**
 * Custom renderer for extending the editor with new block types.
 *
 * @property render - Function that renders the block to React nodes
 */
export interface CustomBlockRenderer {
  render: (block: Block) => ReactNode;
}

/**
 * Page item for the mention autocomplete menu.
 *
 * @property id - Unique identifier for the page
 * @property title - Display title of the page
 * @property icon - Icon emoji or URL for the page
 */
export interface MentionPageItem {
  isChild?: boolean;
  id: string;
  title: string;
  icon: string;
}

/**
 * Props for the QuiltEditor root component.
 *
 * @property initialBlocks - Initial block structure for the editor
 * @property onChange - Callback fired when blocks change
 * @property theme - Color theme: 'light' or 'dark'
 * @property customBlockRenderers - Custom renderers for block types
 * @property placeholder - Placeholder text for empty editor
 * @property mentionPages - Available pages for @ mentions
 */
export interface QuiltEditorProps {
  initialBlocks: Block[];
  linkedDatabasePageId?: string;
  childPages?: {
    save: () => Promise<boolean>;
    create: (title: string, creationId: string, initialBlocks?: Block[]) => Promise<MentionPageItem>;
    trash: (pages: import('../../../../worker/src/lib/library-types').ConversionGuard['pages']) => Promise<{ trashIds: string[] }>;
    restore: (trashIds: string[]) => Promise<{ remainingTrashIds: string[] }>;
    open: (id: string) => void;
    refresh: () => void;
  };
  onCreateDatabase?: (anchorId: string, mode: DatabaseBlockMode, options?: { waitForSave?: boolean }) => void;
  collaboration?: CollaborationClient;
  onChange?: (blocks: Block[]) => void;
  theme?: 'light' | 'dark';
  customBlockRenderers?: Record<string, CustomBlockRenderer>;
  placeholder?: string;
  mentionPages?: MentionPageItem[];
}
