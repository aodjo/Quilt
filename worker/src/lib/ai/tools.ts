/**
 * Tools the model may call, and their execution.
 *
 * The authorization rule here is the important one: the acting user comes from
 * the SESSION, never from anything the model produced. A model can name a page
 * id, but it cannot name whose permissions to use — so a prompt injection
 * hidden in page content can at most ask for pages the reader could already
 * open themselves.
 */
import { customAlphabet } from 'nanoid';
import type { Page } from '../../types';
import { canAccessPage } from '../../db/access';
import { getPage, getPageContent, setPageContent, insertPage, searchPages, listSiblingPages } from '../../db/pages';
import { listTeamsForUser } from '../../db/teams';

const newPageId = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 22);

/** One callable tool. */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'search_pages',
    description: '노트 페이지를 검색합니다. 제목과 내용에서 키워드를 찾습니다.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: '검색할 키워드' } },
      required: ['query'],
    },
  },
  {
    name: 'read_page',
    description: '특정 페이지의 전체 내용을 읽습니다.',
    parameters: {
      type: 'object',
      properties: { pageId: { type: 'string', description: '페이지 ID' } },
      required: ['pageId'],
    },
  },
  {
    name: 'create_page',
    description: '새로운 페이지를 생성합니다.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '페이지 제목' },
        parentId: { type: 'string', description: '부모 페이지 ID (선택)' },
      },
      required: ['title'],
    },
  },
  {
    name: 'update_blocks',
    description: '페이지의 블록 내용을 수정합니다. 기존 내용을 새 내용으로 교체합니다.',
    parameters: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: '페이지 ID' },
        content: { type: 'string', description: '새로운 페이지 내용 (JSON 블록 배열 문자열)' },
      },
      required: ['pageId', 'content'],
    },
  },
];

/** Anthropic tool shape. */
export function toAnthropicTools() {
  return TOOL_DEFINITIONS.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
}

/** OpenAI and xAI tool shape. */
export function toOpenAITools() {
  return TOOL_DEFINITIONS.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

/** Gemini tool shape. Gemini's Schema type has no additionalProperties. */
export function toGeminiTools() {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (k === 'additionalProperties') continue;
        out[k] = strip(v);
      }
      return out;
    }
    return value;
  };
  return [
    {
      functionDeclarations: TOOL_DEFINITIONS.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: strip(t.parameters),
      })),
    },
  ];
}

/** Rejects content that is not a well-formed block array. */
function isBlockArray(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return false;
    return parsed.every((b) => b && typeof b === 'object' && typeof (b as { type?: unknown }).type === 'string');
  } catch {
    return false;
  }
}

/**
 * Runs one tool call.
 *
 * @param db D1 binding.
 * @param name Tool name from the model.
 * @param args Tool arguments from the model.
 * @param userId Acting user, taken from the session.
 * @return JSON string handed back to the model.
 */
export async function executeTool(
  db: D1Database,
  name: string,
  args: Record<string, unknown>,
  userId: string,
): Promise<string> {
  const teamIds = (await listTeamsForUser(db, userId)).map((t) => t.id);

  switch (name) {
    case 'search_pages': {
      const results = await searchPages(db, String(args.query ?? ''), userId, teamIds, 10);
      return JSON.stringify(results);
    }

    case 'read_page': {
      const page = await getPage(db, String(args.pageId ?? ''));
      if (!page) return JSON.stringify({ error: '페이지를 찾을 수 없습니다.' });
      if (!(await canAccessPage(db, userId, page))) return JSON.stringify({ error: '접근 권한이 없습니다.' });
      const content = await getPageContent(db, page.id);
      return JSON.stringify({ title: page.title, icon: page.icon, content: content?.content ?? '' });
    }

    case 'create_page': {
      const parentId = args.parentId ? String(args.parentId) : null;
      if (parentId) {
        // A parent the caller cannot see would let the model file a page
        // somewhere the caller has no business writing to.
        const parent = await getPage(db, parentId);
        if (!parent || !(await canAccessPage(db, userId, parent))) {
          return JSON.stringify({ error: '상위 페이지에 접근할 수 없습니다.' });
        }
      }

      const siblings = await listSiblingPages(db, { parentId, scope: 'personal', ownerId: userId, teamId: null });
      const now = Date.now();
      const page: Page = {
        id: newPageId(),
        title: String(args.title ?? ''),
        parentId,
        type: 'doc',
        icon: '',
        cover: '',
        scope: 'personal',
        ownerId: userId,
        teamId: null,
        order: siblings.length,
        createdAt: now,
        updatedAt: now,
      };
      await insertPage(db, page);
      await setPageContent(db, page.id, 'doc', '');
      return JSON.stringify({ id: page.id, title: page.title });
    }

    case 'update_blocks': {
      const page = await getPage(db, String(args.pageId ?? ''));
      if (!page) return JSON.stringify({ error: '페이지를 찾을 수 없습니다.' });
      if (!(await canAccessPage(db, userId, page))) return JSON.stringify({ error: '접근 권한이 없습니다.' });

      const content = String(args.content ?? '');
      // This call replaces the WHOLE page. Writing unvalidated text would make
      // the document unparseable and lose it.
      if (!isBlockArray(content)) {
        return JSON.stringify({ error: '내용이 올바른 블록 배열 JSON이 아닙니다.' });
      }
      await setPageContent(db, page.id, page.type, content);
      return JSON.stringify({ success: true });
    }

    default:
      return JSON.stringify({ error: `알 수 없는 도구: ${name}` });
  }
}
