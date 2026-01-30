export type BlockType =
  | 'paragraph'
  | 'heading'
  | 'bulletListItem'
  | 'numberedListItem'
  | 'checkListItem'
  | 'codeBlock'
  | 'quote'
  | 'childPage';

export interface TextStyle {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}

export type TextColor =
  | 'default' | 'gray' | 'brown' | 'orange' | 'yellow'
  | 'green' | 'blue' | 'purple' | 'pink' | 'red';

export type BgColor =
  | 'default' | 'gray' | 'brown' | 'orange' | 'yellow'
  | 'green' | 'blue' | 'purple' | 'pink';

export interface InlineContent {
  type: 'text';
  text: string;
  styles: TextStyle;
}

export interface BlockProps {
  textColor?: TextColor;
  backgroundColor?: BgColor;
  textAlignment?: 'left' | 'center' | 'right';
  level?: 1 | 2 | 3;
  checked?: boolean;
  pageId?: string;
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

export interface QuiltEditorProps {
  initialBlocks: Block[];
  onChange?: (blocks: Block[]) => void;
  theme?: 'light' | 'dark';
  customBlockRenderers?: Record<string, CustomBlockRenderer>;
  placeholder?: string;
}
