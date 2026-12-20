import { contentToText } from '../../../client/src/lib/editor/inline-text';
import { isParseError, parseContent } from '../../../client/src/lib/editor/serialization';
import { normalizeDatabase } from './database';
import { evaluateDatabase } from './database-formula';

export function displayedPageText(pageId: string, type: string, content: string,
  childTitles: ReadonlyMap<string, { title: string; archived: boolean }>) {
  if (type === 'database') {
    try {
      const data = normalizeDatabase(JSON.parse(content));
      const title = data.schema.properties.find((property) => property.type === 'title')!;
      data.rows = data.rows.filter((row) => !row.pageId || !childTitles.get(row.pageId)?.archived);
      for (const row of data.rows) {
        const child = row.pageId ? childTitles.get(row.pageId) : undefined;
        if (child) row.cells[title.id] = child.title;
      }
      const computed = evaluateDatabase(data, { [pageId]: data }).computed;
      const names = data.schema.properties.map((property) => property.name);
      const cells = data.rows.flatMap((row) =>
        data.schema.properties.flatMap((property) => {
          if (['relation', 'person', 'created_by', 'last_edited_by'].includes(property.type)) return [];
          const value = ['formula', 'rollup'].includes(property.type) ? computed[row.id]?.[property.id] : row.cells[property.id];
          return (Array.isArray(value) ? value : [value]).map((part) =>
            property.options?.find((option) => option.id === part)?.name ??
            (typeof part === 'string' || typeof part === 'number' ? String(part) : ''),
          );
        }),
      );
      return [...names, ...cells].join('\n');
    } catch {
      return '';
    }
  }

  const blocks = parseContent(content);
  if (isParseError(blocks)) return '';
  const visit = (list: typeof blocks): string => list.map((block) => [
    contentToText(block.content),
    block.type === 'mathBlock' ? block.props.latex : block.type === 'urlEmbed' ? block.props.url : '',
    visit(block.children),
  ].filter(Boolean).join('\n')).join('\n');
  return visit(blocks);
}
