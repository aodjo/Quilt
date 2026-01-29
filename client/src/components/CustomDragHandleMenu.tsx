import {
  DragHandleMenu,
  RemoveBlockItem,
  BlockColorsItem,
  useComponentsContext,
  useBlockNoteEditor,
  SideMenu,
  SideMenuController,
  DragHandleButton,
} from '@blocknote/react';

export function CustomDragHandleMenu() {
  const editor = useBlockNoteEditor<any, any, any>();
  const Components = useComponentsContext()!;

  return (
    <DragHandleMenu>
      {/* 전환 (Turn into) - submenu */}
      <Components.Generic.Menu.Root position="right" sub={true}>
        <Components.Generic.Menu.Trigger sub={true}>
          <Components.Generic.Menu.Item className="bn-menu-item" subTrigger={true}>
            전환
          </Components.Generic.Menu.Item>
        </Components.Generic.Menu.Trigger>
        <Components.Generic.Menu.Dropdown sub={true} className="bn-menu-dropdown">
          {[
            { type: 'paragraph', label: '텍스트' },
            { type: 'heading', label: '제목1', props: { level: 1 } },
            { type: 'heading', label: '제목2', props: { level: 2 } },
            { type: 'heading', label: '제목3', props: { level: 3 } },
            { type: 'bulletListItem', label: '글머리 기호 목록' },
            { type: 'numberedListItem', label: '번호 매기기 목록' },
            { type: 'checkListItem', label: '할 일 목록' },
            { type: 'codeBlock', label: '코드' },
            { type: 'quote', label: '인용' },
          ].map((item) => (
            <Components.Generic.Menu.Item
              key={item.label}
              className="bn-menu-item"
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
      <BlockColorsItem>색</BlockColorsItem>

      {/* 복제 (Duplicate) */}
      <Components.Generic.Menu.Item
        className="bn-menu-item"
        onClick={() => {
          const block = editor.getTextCursorPosition().block;
          editor.insertBlocks([{ ...block, id: undefined as any }], block, 'after');
        }}
      >
        복제
      </Components.Generic.Menu.Item>

      {/* 삭제 (Delete) */}
      <RemoveBlockItem>삭제</RemoveBlockItem>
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
