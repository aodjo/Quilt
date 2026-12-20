/**
 * Available block types in the editor.
 *
 * Each type has its own rendering behavior and properties.
 */
export type BlockType =
  | 'paragraph'
  | 'heading'
  | 'bulletListItem'
  | 'numberedListItem'
  | 'checkListItem'
  | 'codeBlock'
  | 'toggle'
  | 'quote'
  | 'mathBlock'
  | 'urlEmbed'
  | 'linkedDatabase';

/**
 * Inline text styling options.
 *
 * Multiple styles can be combined on a single text segment.
 *
 * @property bold - Bold text weight
 * @property italic - Italic text style
 * @property code - Monospace code styling
 * @property underline - Underlined text
 * @property strikethrough - Strikethrough text
 * @property textColor - Text color value
 * @property backgroundColor - Background highlight color
 * @property link - URL for hyperlinks
 * @property latex - LaTeX math formula rendering
 */
export interface TextStyle {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  textColor?: string;
  backgroundColor?: string;
  link?: string;
  latex?: boolean;
}

/** Available text color options for blocks. */
export type TextColor =
  'default' | 'gray' | 'brown' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple' | 'pink' | 'red';

/** Available background color options for blocks. */
export type BgColor =
  'default' | 'gray' | 'brown' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple' | 'pink';

/** Union type for inline content: either styled text or a mention. */
export type InlineContent = TextContent | MentionContent;

/**
 * Styled text segment within a block.
 *
 * @property type - Discriminator for content type
 * @property text - The actual text content
 * @property styles - Applied text styles
 */
export interface TextContent {
  type: 'text';
  text: string;
  styles: TextStyle;
}

/**
 * Mention reference to a user or page.
 *
 * @property type - Discriminator for content type
 * @property mentionType - Type of entity being mentioned
 * @property id - Unique identifier of the mentioned entity
 * @property name - Display name for the mention
 */
export interface MentionContent {
  type: 'mention';
  mentionType: 'user' | 'page';
  id: string;
  name: string;
}

/**
 * Block-level properties that vary by block type.
 *
 * @property textColor - Text color for the entire block
 * @property backgroundColor - Background color for the entire block
 * @property textAlignment - Text alignment within the block
 * @property level - Heading level (1-4) for heading blocks
 * @property checked - Checkbox state for checkListItem blocks
 * @property latex - LaTeX source for mathBlock blocks
 * @property url - URL for urlEmbed blocks
 * @property language - Programming language for codeBlock blocks
 */
export interface BlockProps {
  textColor?: TextColor;
  backgroundColor?: BgColor;
  textAlignment?: 'left' | 'center' | 'right';
  level?: 1 | 2 | 3 | 4;
  checked?: boolean;
  latex?: string;
  url?: string;
  linkedViewId?: string;
  linkedDisplay?: 'page';
  linkedSnapshot?: string;
  language?: string;
}

/**
 * Core block structure representing a document node.
 *
 * @property id - Unique identifier for the block
 * @property type - Type of block determining rendering behavior
 * @property props - Block-level properties
 * @property content - Array of inline content segments
 * @property children - Nested child blocks (for hierarchical structures)
 */
export interface Block {
  id: string;
  type: BlockType;
  props: BlockProps;
  content: InlineContent[];
  children: Block[];
}
