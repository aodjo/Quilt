import { createReactBlockSpec } from '@blocknote/react';
import { defaultBlockSpecs, BlockNoteSchema } from '@blocknote/core';
import { useNavigate } from 'react-router-dom';
import { useAppContext } from '../App';
import { PageIcon, DatabaseIcon } from './SidebarItem';

const ChildPageRender = (props: { block: { props: { pageId: string } } }) => {
  const { pages } = useAppContext();
  const navigate = useNavigate();
  const childPage = pages[props.block.props.pageId];

  if (!childPage) {
    return (
      <div className="child-page-block missing" contentEditable={false}>
        <span className="child-page-icon"><PageIcon /></span>
        <span className="child-page-title">삭제된 페이지</span>
      </div>
    );
  }

  return (
    <div
      className="child-page-block"
      contentEditable={false}
      onClick={() => navigate(`/${childPage.id}`)}
    >
      <span className="child-page-icon">
        {childPage.icon ? childPage.icon : childPage.type === 'database' ? <DatabaseIcon /> : <PageIcon />}
      </span>
      <span className="child-page-title">{childPage.title || '제목 없음'}</span>
    </div>
  );
};

export const childPageSpec = createReactBlockSpec(
  {
    type: 'childPage' as const,
    propSchema: {
      pageId: { default: '' },
    },
    content: 'none' as const,
  },
  {
    render: (props) => <ChildPageRender block={props.block as any} />,
  }
);

export const schema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    childPage: childPageSpec,
  },
});

export type AppSchema = typeof schema;
