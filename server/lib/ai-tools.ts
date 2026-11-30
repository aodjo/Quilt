/**
 * AI Tools - Tool definitions and execution for AI function calling.
 *
 * Defines tools that AI can call (search, read, create, update pages)
 * and provides format converters for different AI providers.
 */
const pages = require('./pages.ts') as import('./pages.ts').Module;
const teams = require('./teams.ts') as import('./teams.ts').Module;

/** Tool definitions for AI function calling. */
const TOOL_DEFINITIONS = [
  {
    name: 'search_pages',
    description: '노트 페이지를 검색합니다. 제목과 내용에서 키워드를 찾습니다.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '검색할 키워드' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_page',
    description: '특정 페이지의 전체 내용을 읽습니다.',
    parameters: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: '페이지 ID' },
      },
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

/** Converts tool definitions to Anthropic API format. */
function toAnthropicTools() {
  return TOOL_DEFINITIONS.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
}

/** Converts tool definitions to OpenAI API format. */
function toOpenAITools() {
  return TOOL_DEFINITIONS.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

/** Converts tool definitions to Gemini API format. */
function toGeminiTools() {
  return [
    {
      functionDeclarations: TOOL_DEFINITIONS.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    },
  ];
}

/**
 * Validates AI supplied page content as a block array.
 *
 * @param {*} content - Raw content from the tool call
 * @returns {string|null} Normalized JSON string, or null when malformed
 */
function normalizeBlockContent(content: any) {
  let blocks = content;
  if (typeof blocks === 'string') {
    try {
      blocks = JSON.parse(blocks);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(blocks) || blocks.length === 0) return null;

  for (const block of blocks) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
    if (typeof block.type !== 'string' || !block.type.trim()) return null;
    if (
      block.content !== undefined &&
      !Array.isArray(block.content) &&
      typeof block.content !== 'string'
    )
      return null;
    if (
      block.props !== undefined &&
      (typeof block.props !== 'object' || block.props === null || Array.isArray(block.props))
    )
      return null;
    if (block.children !== undefined && !Array.isArray(block.children)) return null;
  }

  return JSON.stringify(blocks);
}

/**
 * Executes a tool call and returns the result.
 *
 * Handles: search_pages, read_page, create_page, update_blocks.
 *
 * @param {string} name - Tool name
 * @param {Object} args - Tool arguments
 * @param {string} userId - User ID for access control
 * @returns {string} JSON stringified result
 */
function executeTool(name: string, args: any, userId: string) {
  const teamIds = teams.getUserTeams(userId).map((t) => t.id);

  switch (name) {
    case 'search_pages': {
      const results = pages.searchPages(args.query, userId, teamIds);
      return JSON.stringify(results.slice(0, 10));
    }

    case 'read_page': {
      const page = pages.getPage(args.pageId);
      if (!page) return JSON.stringify({ error: '페이지를 찾을 수 없습니다.' });
      if (!pages.canAccessPage(userId, page))
        return JSON.stringify({ error: '접근 권한이 없습니다.' });
      const content = pages.getPageContent(args.pageId);
      return JSON.stringify({ title: page.title, icon: page.icon, content });
    }

    case 'create_page': {
      const parentId = typeof args.parentId === 'string' ? args.parentId.trim() : '';
      if (args.parentId != null && args.parentId !== '' && !parentId) {
        return JSON.stringify({ error: '페이지를 찾을 수 없습니다.' });
      }
      if (parentId) {
        const parent = pages.getPage(parentId);
        if (!parent) return JSON.stringify({ error: '페이지를 찾을 수 없습니다.' });
        if (!pages.canAccessPage(userId, parent))
          return JSON.stringify({ error: '접근 권한이 없습니다.' });
      }
      const page = pages.createPage({
        title: args.title,
        parentId: parentId || null,
        type: 'doc',
        scope: 'personal',
        ownerId: userId,
        teamId: null,
      });
      return JSON.stringify({ id: page.id, title: page.title });
    }

    case 'update_blocks': {
      const page = pages.getPage(args.pageId);
      if (!page) return JSON.stringify({ error: '페이지를 찾을 수 없습니다.' });
      if (!pages.canAccessPage(userId, page))
        return JSON.stringify({ error: '접근 권한이 없습니다.' });
      const content = normalizeBlockContent(args.content);
      if (!content) {
        return JSON.stringify({ error: 'content는 블록 객체로 이루어진 JSON 배열이어야 합니다.' });
      }
      pages.savePageContent(args.pageId, content);
      return JSON.stringify({ success: true });
    }

    default:
      return JSON.stringify({ error: `알 수 없는 도구: ${name}` });
  }
}

const publicApi = {
  TOOL_DEFINITIONS,
  toAnthropicTools,
  toOpenAITools,
  toGeminiTools,
  executeTool,
};
module.exports = publicApi;
export type Module = typeof publicApi;
