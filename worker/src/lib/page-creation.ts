import { DATABASE_VIEW_TYPES, type DbData, type DbProperty, type DbView } from './database-types';
import { normalizeDatabase } from './database';
import { defaultStatusOptions } from './database-status';

export const isDatabaseView = (value: unknown): value is DbView['type'] =>
  typeof value === 'string' && DATABASE_VIEW_TYPES.includes(value as DbView['type']);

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
    timeline: ko ? '타임라인' : 'Timeline',
    chart: ko ? '차트' : 'Chart',
    map: ko ? '지도' : 'Map',
    feed: ko ? '피드' : 'Feed',
    dashboard: ko ? '대시보드' : 'Dashboard',
    form: ko ? '양식 작성기' : 'Form builder',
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
  const views = [view];
  if (type === 'board') {
    const optionIds = { todo: 'todo', inProgress: 'doing', complete: 'done' };
    properties.push({
      id: 'status',
      name: ko ? '상태' : 'Status',
      type: 'status',
      statusDefaultOptionId: optionIds.todo,
      options: defaultStatusOptions(locale).map((option) => ({
        ...option, id: optionIds[option.statusCategory],
      })),
    });
    view.groupBy = 'status';
    view.groupSettings = { propertyId: 'status', mode: 'statusCategory' };
  } else if (type === 'calendar' || type === 'timeline') {
    properties.push({ id: 'date', name: ko ? '날짜' : 'Date', type: 'date' });
    view.dateProperty = 'date';
    if (type === 'calendar') view.hiddenProperties = ['date'];
  } else if (type === 'map') {
    properties.push({ id: 'location', name: ko ? '위치' : 'Location', type: 'place' });
    view.mapBy = 'location';
  } else if (type === 'dashboard') {
    view.dashboard = [];
    views.push({ ...view, id: 'table', name: ko ? '표' : 'Table', type: 'table', dashboard: undefined });
  } else if (type === 'form') {
    properties[0] = { id: 'title', name: ko ? '질문 1' : 'Question 1', type: 'title' };
    properties.push({ id: 'respondent', name: ko ? '응답자' : 'Respondent', type: 'created_by' }, {
      id: 'question-2', name: ko ? '질문 2' : 'Question 2', type: 'multi_select',
      options: [1, 2, 3].map((index) => ({ id: `option-${index}`, name: `${ko ? '옵션' : 'Option'} ${index}`, color: 'default' })),
    });
    view.propertyOrder = properties.map(({ id }) => id);
    view.form = { questions: [{ propertyId: 'title' }, { propertyId: 'question-2', choiceDisplay: 'list', maxChoices: 1 }],
      workspaceResponses: true };
    views.push({ ...view, id: 'responses', name: ko ? '응답' : 'Responses', type: 'table', form: undefined });
  }
  return normalizeDatabase({
    version: 2,
    revision: 0,
    title,
    schema: { properties },
    rows: [],
    views,
    defaultViewId: 'default',
  });
}
