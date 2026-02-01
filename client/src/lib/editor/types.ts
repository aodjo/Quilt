export type BlockType =
  | 'paragraph'
  | 'heading'
  | 'bulletListItem'
  | 'numberedListItem'
  | 'checkListItem'
  | 'codeBlock'
  | 'quote'
  | 'childPage'
  | 'mathBlock'
  | 'urlEmbed';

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

export type TextColor =
  | 'default' | 'gray' | 'brown' | 'orange' | 'yellow'
  | 'green' | 'blue' | 'purple' | 'pink' | 'red';

export type BgColor =
  | 'default' | 'gray' | 'brown' | 'orange' | 'yellow'
  | 'green' | 'blue' | 'purple' | 'pink';

export type InlineContent = TextContent | MentionContent;

export interface TextContent {
  type: 'text';
  text: string;
  styles: TextStyle;
}

export interface MentionContent {
  type: 'mention';
  mentionType: 'user' | 'page';
  id: string;
  name: string;
}

export interface BlockProps {
  textColor?: TextColor;
  backgroundColor?: BgColor;
  textAlignment?: 'left' | 'center' | 'right';
  level?: 1 | 2 | 3;
  checked?: boolean;
  pageId?: string;
  latex?: string;
  url?: string;
}

export interface Block {
  id: string;
  type: BlockType;
  props: BlockProps;
  content: InlineContent[];
  children: Block[];
}

export interface CustomBlockRenderer {
  render: (block: Block) => React.ReactNode;
}

export interface MentionPageItem {
  id: string;
  title: string;
  icon: string;
}

export interface QuiltEditorProps {
  initialBlocks: Block[];
  onChange?: (blocks: Block[]) => void;
  theme?: 'light' | 'dark';
  customBlockRenderers?: Record<string, CustomBlockRenderer>;
  placeholder?: string;
  mentionPages?: MentionPageItem[];
}
