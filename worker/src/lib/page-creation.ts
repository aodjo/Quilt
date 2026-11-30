import type { DbData, DbProperty, DbView } from './database-types';
import { normalizeDatabase } from './database';

const VIEWS = ['table', 'board', 'gallery', 'list', 'calendar'] as const;
export const isDatabaseView = (value: unknown): value is DbView['type'] =>
  typeof value === 'string' && VIEWS.includes(value as DbView['type']);

/** Do not normalize unknown blocks into blank paragraphs before checking. */
export function isEmptyDocumentBlocks(blocks: unknown): boolean {
  if (!Array.isArray(blocks)) return false;
  return blocks.every((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const block = raw as Record<string, unknown>;
    if (
      typeof block.id !== 'string' ||
      !block.id ||
      block.id.length > 200 ||
      block.type !== 'paragraph' ||
      !Array.isArray(block.content)
    )
      return false;
    if (
      !Array.isArray(block.children) ||
      block.children.length ||
      Object.keys(block).some(
        (key) => !['id', 'type', 'props', 'content', 'children'].includes(key),
      )
    )
      return false;
    if (!block.props || typeof block.props !== 'object' || Array.isArray(block.props)) return false;
    const props = block.props as Record<string, unknown>;
    if (
      Object.entries(props).some(([key, value]) =>
        key === 'textColor' || key === 'backgroundColor'
          ? value !== undefined && value !== 'default'
          : key === 'textAlignment'
            ? value !== undefined && !['left', 'center', 'right'].includes(String(value))
            : !['level', 'checked', 'latex', 'url', 'language'].includes(key) ||
              value !== undefined,
      )
    )
      return false;
    return block.content.every((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      const content = raw as Record<string, unknown>;
      return (
        content.type === 'text' &&
        content.text === '' &&
        !!content.styles &&
        typeof content.styles === 'object' &&
        !Array.isArray(content.styles) &&
        Object.entries(content.styles).every(([key, value]) =>
          ['bold', 'italic', 'code', 'underline', 'strikethrough', 'latex'].includes(key)
            ? value === false || value === undefined
            : ['textColor', 'backgroundColor'].includes(key)
              ? value === 'default' || value === undefined
              : key === 'link' && (value === '' || value === undefined),
        ) &&
        Object.keys(content).every((key) => ['type', 'text', 'styles'].includes(key))
      );
    });
  });
}
export function isEmptyDocumentContent(content: string): boolean {
  if (typeof content !== 'string') return false;
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return false;
  try {
    const value: unknown = JSON.parse(content);
    if (Array.isArray(value)) return isEmptyDocumentBlocks(value);
    if (value && typeof value === 'object') {
      const wrapper = value as Record<string, unknown>;
      return (
        wrapper.format === 'markdown' &&
        typeof wrapper.content === 'string' &&
        !wrapper.content.trim()
      );
    }
  } catch {
    /* Opaque or malformed content must never be overwritten. */
  }
  return false;
}

export function initialDatabaseData(
  title: string,
  type: DbView['type'] = 'table',
  locale: 'ko' | 'en' = 'ko',
): DbData {
  if (!isDatabaseView(type)) throw new Error('Invalid database view');
  const ko = locale === 'ko';
  const properties: DbProperty[] = [{ id: 'title', name: ko ? '제목' : 'Name', type: 'title' }];
  const name = {
    table: ko ? '표' : 'Table',
    board: ko ? '보드' : 'Board',
    gallery: ko ? '갤러리' : 'Gallery',
    list: ko ? '리스트' : 'List',
    calendar: ko ? '캘린더' : 'Calendar',
  }[type];
  const view: DbView = {
    id: 'default',
    name,
    type,
    filters: [],
    filterMode: 'and',
    sorts: [],
    hiddenProperties: [],
    propertyOrder: ['title'],
    widths: {},
  };
  if (type === 'board') {
    properties.push({
      id: 'status',
      name: ko ? '상태' : 'Status',
      type: 'status',
      options: [
        { id: 'todo', name: ko ? '시작 전' : 'Not started', color: 'gray' },
        { id: 'doing', name: ko ? '진행 중' : 'In progress', color: 'blue' },
        { id: 'done', name: ko ? '완료' : 'Done', color: 'green' },
      ],
    });
    view.groupBy = 'status';
  } else if (type === 'calendar') {
    properties.push({ id: 'date', name: ko ? '날짜' : 'Date', type: 'date' });
    view.dateProperty = 'date';
  }
  return normalizeDatabase({
    version: 2,
    revision: 0,
    title,
    schema: { properties },
    rows: [],
    views: [view],
    defaultViewId: 'default',
  });
}
