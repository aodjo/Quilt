import { csvField } from './csv';
import { readWorkspaceContentCursor, searchWorkspaceContent } from '../db/workspace-content-search';
import { type WorkspaceTrashActor } from '../db/workspace-trash-access';
import { workspaceRole } from '../db/workspaces';
import type { WorkspaceContentFilters, WorkspaceContentItem, WorkspaceContentStatus } from './workspace-content-types';
import type { Locale } from '../types';

const labels = {
  en: {
    headers: ['Page ID', 'Title', 'Type', 'Status', 'Location', 'Parent page', 'Teamspace', 'Audience', 'Owner', 'Created by',
      'Created at', 'Last edited by', 'Last edited at', 'Moved to Trash at', 'Retention deadline', 'Shared with'],
    Type: { doc: 'Page', database: 'Database' },
    Status: { active: 'Active', archived: 'Archived', trash: 'In Trash', deleted: 'Deleted' },
    Location: { personal: 'Private pages', team: 'Teamspace' },
    Audience: { private: 'Private', internal: 'Shared internally', workspace: 'Shared within workspace', external: 'Shared externally', web: 'Published to web' },
    Access: { view: 'Can view', comment: 'Can comment', edit: 'Can edit', full: 'Full access' },
    protected: 'Protected content',
  },
  ko: {
    headers: ['페이지 ID', '제목', '유형', '상태', '위치', '상위 페이지', '팀스페이스', '접근 범위', '소유자', '생성자',
      '생성일', '최종 편집자', '최종 편집일', '휴지통으로 이동한 시각', '보존 기한', '공유받은 사람'],
    Type: { doc: '페이지', database: '데이터베이스' },
    Status: { active: '활성', archived: '보관됨', trash: '휴지통', deleted: '삭제됨' },
    Location: { personal: '개인 페이지', team: '팀스페이스' },
    Audience: { private: '비공개', internal: '내부 공유', workspace: '워크스페이스 공유', external: '외부 공유', web: '웹에 게시됨' },
    Access: { view: '보기', comment: '댓글', edit: '편집', full: '전체 권한' },
    protected: '보호된 콘텐츠',
  },
} satisfies Record<Locale, object>;

function isoDate(timestamp?: number) {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

const csvRow = (cells: string[]) => cells.map((cell) => csvField(cell)).join(',') + '\r\n';

function metadataLine(item: WorkspaceContentItem, text: typeof labels[Locale]) {
  const share = (item.sharedWith ?? []).map(({ name, permission }) => `${name} (${text.Access[permission]})`).join('; ');
  const status = item.status === 'active' && item.archived ? 'archived' : item.status;
  return csvRow([
    item.pageId, item.protected ? text.protected : item.title, text.Type[item.type], text.Status[status],
    item.scope ? text.Location[item.scope] : '', item.parentTitle ?? '', item.teamspaceName ?? '', text.Audience[item.audience],
    item.ownerName ?? '', item.creatorName ?? '', isoDate(item.createdAt), item.lastEditorName ?? '', isoDate(item.editedAt),
    isoDate(item.deletedAt), isoDate(item.expiresAt), share,
  ]);
}

export async function workspaceContentCsv(db: D1Database, actor: WorkspaceTrashActor, status: WorkspaceContentStatus,
  query: string, filters: WorkspaceContentFilters, locale: Locale, signal: AbortSignal,
) {
  const text = labels[locale];
  const encode = new TextEncoder();
  const initial = await searchWorkspaceContent(db, actor, status, query, null, filters, { refreshIndex: true, signal });
  signal.throwIfAborted();
  let first = true;
  let next = initial.nextCursor;
  let cancelled = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) return;
      signal.throwIfAborted();
      if (first) {
        first = false;
        controller.enqueue(encode.encode('\ufeff' + csvRow(text.headers) + initial.items.map((item) => metadataLine(item, text)).join('')));
      } else if (next) {
        const cursor = readWorkspaceContentCursor(next);
        if (!cursor || await workspaceRole(db, actor.workspaceId, actor.actorId) !== 'owner') {
          if (!cancelled) controller.error(new Error('Content export is no longer available'));
          return;
        }
        if (cancelled) return;
        const page = await searchWorkspaceContent(db, actor, status, query, cursor, filters, { refreshIndex: false, signal });
        if (cancelled) return;
        signal.throwIfAborted();
        next = page.nextCursor;
        controller.enqueue(encode.encode(page.items.map((item) => metadataLine(item, text)).join('')));
      }
      if (!next) controller.close();
    },
    cancel() { cancelled = true; },
  });
}
