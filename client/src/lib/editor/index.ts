/**
 * QuiltEditor - A block-based rich text editor.
 *
 * Public API exports for integrating the editor into applications.
 * Includes the main component, serialization utilities, and type definitions.
 */

export { QuiltEditor } from './QuiltEditor';
export { parseContent, serializeBlocks } from './serialization';
export { createBlock, generateId } from './utils';
export type {
  Block,
  BlockType,
  BlockProps,
  InlineContent,
  TextContent,
  MentionContent,
  TextStyle,
  TextColor,
  BgColor,
  CustomBlockRenderer,
  QuiltEditorProps,
} from './types';
