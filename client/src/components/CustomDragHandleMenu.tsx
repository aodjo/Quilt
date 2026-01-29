import {
  DragHandleMenu,
  RemoveBlockItem,
  useComponentsContext,
  useBlockNoteEditor,
  SideMenu,
  SideMenuController,
  DragHandleButton,
} from '@blocknote/react';

const TEXT_COLORS = [
  { value: 'default', label: '기본 텍스트' },
  { value: 'gray', label: '회색 텍스트' },
  { value: 'brown', label: '갈색 텍스트' },
  { value: 'orange', label: '주황색 텍스트' },
  { value: 'yellow', label: '노란색 텍스트' },
  { value: 'green', label: '초록색 텍스트' },
  { value: 'blue', label: '파란색 텍스트' },
  { value: 'purple', label: '보라색 텍스트' },
  { value: 'pink', label: '분홍색 텍스트' },
  { value: 'red', label: '빨간색 텍스트' },
];

const BG_COLORS = [
  { value: 'default', label: '기본 배경' },
  { value: 'gray', label: '회색 배경' },
  { value: 'brown', label: '갈색 배경' },
  { value: 'orange', label: '주황색 배경' },
  { value: 'yellow', label: '노란색 배경' },
  { value: 'green', label: '초록색 배경' },
  { value: 'blue', label: '파란색 배경' },
  { value: 'purple', label: '보라색 배경' },
  { value: 'pink', label: '분홍색 배경' },
];

const COLOR_MAP: Record<string, string> = {
  default: 'currentColor',
  gray: '#9b9a97',
  brown: '#64473a',
  orange: '#d9730d',
  yellow: '#dfab01',
  green: '#0f7b6c',
  blue: '#0b6e99',
  purple: '#6940a5',
  pink: '#ad1a72',
  red: '#e03e3e',
};

const BG_COLOR_MAP: Record<string, string> = {
  default: 'transparent',
  gray: '#ebeced',
  brown: '#e9e5e3',
  orange: '#faebdd',
  yellow: '#fbf3db',
  green: '#ddedea',
  blue: '#ddebf1',
  purple: '#eae4f2',
  pink: '#f4dfeb',
};

const BLOCK_TYPES = [
  { type: 'paragraph', label: '텍스트', icon: (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3 3h10M3 6.5h7M3 10h9M3 13.5h5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/></svg>
  )},
  { type: 'heading', label: '제목1', props: { level: 1 }, icon: (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><text x="2" y="13" fontSize="12" fontWeight="700" fill="currentColor" fontFamily="sans-serif">H1</text></svg>
  )},
  { type: 'heading', label: '제목2', props: { level: 2 }, icon: (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><text x="1.5" y="13" fontSize="12" fontWeight="700" fill="currentColor" fontFamily="sans-serif">H2</text></svg>
  )},
  { type: 'heading', label: '제목3', props: { level: 3 }, icon: (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><text x="1.5" y="13" fontSize="12" fontWeight="700" fill="currentColor" fontFamily="sans-serif">H3</text></svg>
  )},
  { type: 'bulletListItem', label: '글머리 기호 목록', icon: (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="3.5" cy="4.5" r="1.5" fill="currentColor"/><path d="M7 4.5h6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/><circle cx="3.5" cy="8.5" r="1.5" fill="currentColor"/><path d="M7 8.5h6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/><circle cx="3.5" cy="12.5" r="1.5" fill="currentColor"/><path d="M7 12.5h6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/></svg>
  )},
  { type: 'numberedListItem', label: '번호 매기기 목록', icon: (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><text x="1.5" y="6" fontSize="8" fill="currentColor" fontFamily="sans-serif">1.</text><path d="M7 4.5h6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/><text x="1.5" y="11" fontSize="8" fill="currentColor" fontFamily="sans-serif">2.</text><path d="M7 9.5h6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/></svg>
  )},
  { type: 'checkListItem', label: '할 일 목록', icon: (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="2" y="3" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.25"/><path d="M3.5 5.5l1 1 2-2" stroke="currentColor" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round"/><path d="M9 5.5h5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/><rect x="2" y="9" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.25"/><path d="M9 11.5h5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/></svg>
  )},
  { type: 'codeBlock', label: '코드', icon: (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M5.5 4L2.5 8l3 4M10.5 4l3 4-3 4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/></svg>
  )},
  { type: 'quote', label: '인용', icon: (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3 3v10" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"/><path d="M7 5h6M7 8h5M7 11h4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/></svg>
  )},
];

// Icons for menu items
const ConvertIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
    <path d="M12.5 5.5H5M12.5 5.5L10 3M12.5 5.5L10 8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="M3.5 10.5H11M3.5 10.5L6 8M3.5 10.5L6 13" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>
);

const ColorIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
    <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.25"/>
    <path d="M8 2.5v11M2.5 8h11" stroke="currentColor" strokeWidth="1.25"/>
    <path d="M4.1 4.1l7.8 7.8" stroke="currentColor" strokeWidth="1.25"/>
  </svg>
);

const DuplicateIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
    <rect x="5" y="5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.25"/>
    <path d="M11 3H4.5A1.5 1.5 0 003 4.5V11" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/>
  </svg>
);

const DeleteIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
    <path d="M2.5 4.5h11" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/>
    <path d="M6.5 2.5h3a1 1 0 011 1v1h-5v-1a1 1 0 011-1z" stroke="currentColor" strokeWidth="1.25"/>
    <path d="M4 4.5l.5 8.5a1 1 0 001 1h5a1 1 0 001-1l.5-8.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="M6.5 7v4M9.5 7v4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/>
  </svg>
);

export function CustomDragHandleMenu() {
  const editor = useBlockNoteEditor<any, any, any>();
  const Components = useComponentsContext()!;

  return (
    <DragHandleMenu>
      {/* 전환 (Turn into) */}
      <Components.Generic.Menu.Root position="right" sub={true}>
        <Components.Generic.Menu.Trigger sub={true}>
          <Components.Generic.Menu.Item className="bn-menu-item" subTrigger={true} icon={<ConvertIcon />}>
            전환
          </Components.Generic.Menu.Item>
        </Components.Generic.Menu.Trigger>
        <Components.Generic.Menu.Dropdown sub={true} className="bn-menu-dropdown">
          {BLOCK_TYPES.map((item) => (
            <Components.Generic.Menu.Item
              key={item.label}
              className="bn-menu-item"
              icon={item.icon}
              onClick={() => {
                const block = editor.getTextCursorPosition().block;
                editor.updateBlock(block, {
                  type: item.type as any,
                  props: item.props as any,
                });
              }}
            >
              {item.label}
            </Components.Generic.Menu.Item>
          ))}
        </Components.Generic.Menu.Dropdown>
      </Components.Generic.Menu.Root>

      {/* 색 (Colors) */}
      <Components.Generic.Menu.Root position="right" sub={true}>
        <Components.Generic.Menu.Trigger sub={true}>
          <Components.Generic.Menu.Item className="bn-menu-item" subTrigger={true} icon={<ColorIcon />}>
            색
          </Components.Generic.Menu.Item>
        </Components.Generic.Menu.Trigger>
        <Components.Generic.Menu.Dropdown sub={true} className="bn-menu-dropdown bn-color-picker-dropdown">
          <div style={{ padding: '6px 8px', fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)' }}>텍스트 색상</div>
          {TEXT_COLORS.map((c) => (
            <Components.Generic.Menu.Item
              key={'t-' + c.value}
              className="bn-menu-item"
              icon={
                <span style={{
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  width: 18, height: 18, borderRadius: 3, fontWeight: 700, fontSize: 12,
                  color: COLOR_MAP[c.value] || 'currentColor',
                }}>A</span>
              }
              onClick={() => {
                const block = editor.getTextCursorPosition().block;
                editor.updateBlock(block, { props: { textColor: c.value } as any });
              }}
            >
              {c.label}
            </Components.Generic.Menu.Item>
          ))}
          <div style={{ padding: '6px 8px', fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', marginTop: 4 }}>배경 색상</div>
          {BG_COLORS.map((c) => (
            <Components.Generic.Menu.Item
              key={'b-' + c.value}
              className="bn-menu-item"
              icon={
                <span style={{
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  width: 18, height: 18, borderRadius: 3,
                  background: BG_COLOR_MAP[c.value] || 'transparent',
                  border: c.value === 'default' ? '1px solid var(--border-color)' : 'none',
                }}/>
              }
              onClick={() => {
                const block = editor.getTextCursorPosition().block;
                editor.updateBlock(block, { props: { backgroundColor: c.value } as any });
              }}
            >
              {c.label}
            </Components.Generic.Menu.Item>
          ))}
        </Components.Generic.Menu.Dropdown>
      </Components.Generic.Menu.Root>

      {/* 복제 (Duplicate) */}
      <Components.Generic.Menu.Item
        className="bn-menu-item"
        icon={<DuplicateIcon />}
        onClick={() => {
          const block = editor.getTextCursorPosition().block;
          editor.insertBlocks([{ ...block, id: undefined as any }], block, 'after');
        }}
      >
        복제
      </Components.Generic.Menu.Item>

      {/* 삭제 (Delete) */}
      <RemoveBlockItem>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <DeleteIcon />
          삭제
        </span>
      </RemoveBlockItem>
    </DragHandleMenu>
  );
}

export function CustomSideMenu() {
  return (
    <SideMenu>
      <DragHandleButton dragHandleMenu={CustomDragHandleMenu} />
    </SideMenu>
  );
}

export function CustomSideMenuController() {
  return <SideMenuController sideMenu={CustomSideMenu} />;
}
