import { evaluateDatabaseRowMessage } from './database-formula';
import {
  buttonMessageProperty,
  MAX_BUTTON_MESSAGE_LENGTH,
  type DbButtonMessage,
  type DbData,
  type DbRow,
  type DbValue,
} from './database-types';

const display = (value: DbValue): string =>
  Array.isArray(value) ? value.map(display).filter(Boolean).join(', ') : String(value ?? '');

export async function renderDatabaseButtonMessage(
  db: D1Database,
  source: { id: string; workspaceId?: string | null },
  data: DbData,
  row: DbRow,
  message: DbButtonMessage,
  authorName: string,
  now: Date,
  resolveVariable?: (name: string) => DbValue,
  options?: {
    limit: number;
    related: Record<string, DbData>;
    onReference: (id: string) => void;
  },
) {
  if (typeof message === 'string') return message;
  const evaluation = evaluateDatabaseRowMessage(data, source.id, now, resolveVariable, options);
  const properties = new Map(data.schema.properties.map((property) => [property.id, property]));
  const title = data.schema.properties.find(({ type }) => type === 'title');
  const instant = now.toISOString();
  const context = {
    row: title ? display(evaluation.property(row, title)) : '',
    creator: { users: row.createdBy ? [row.createdBy] : [] },
    actor: authorName,
    runDate: instant.slice(0, 10),
    runTime: instant,
  };
  const parts = message.map((part): string | { users: string[] } => {
    switch (part.type) {
      case 'text':
        return part.text;
      case 'context':
        return context[part.value];
      case 'user':
        return { users: [part.userId] };
      case 'variable':
        if (!resolveVariable) throw new Error('A button message variable is unavailable.');
        return display(resolveVariable(part.variableId));
      case 'formula':
        return evaluation.expression(row, part.source);
      case 'property': {
        const property = properties.get(part.propertyId);
        if (!property || !buttonMessageProperty(property)) throw new Error('A button message property is unavailable.');
        const value = evaluation.property(row, property);
        if (property.type === 'person' || property.type === 'created_by' || property.type === 'last_edited_by') {
          const users = Array.isArray(value) ? value : [value];
          return { users: users.filter((value): value is string => typeof value === 'string') };
        }
        return display(value);
      }
    }
  });
  const ids = [...new Set(parts.flatMap((part) => typeof part === 'string' ? [] : part.users))];
  const names = new Map<string, string>();
  if (ids.length && source.workspaceId) {
    const { results } = await db.prepare(`SELECT user.id, COALESCE(NULLIF(user.name,''), user.username) AS name
      FROM users user JOIN workspace_members member ON member.user_id=user.id
      WHERE member.workspace_id=? AND user.id IN (SELECT value FROM json_each(?))`)
      .bind(source.workspaceId, JSON.stringify(ids)).all<{ id: string; name: string }>();
    for (const { id, name } of results) names.set(id, name);
  }
  const rendered = parts.map((part) => typeof part === 'string' ? part :
    part.users.map((id) => names.get(id)).filter(Boolean).join(', ')).join('').trim();
  if (rendered.length > (options?.limit ?? MAX_BUTTON_MESSAGE_LENGTH)) throw new Error('The button message is too long.');
  return rendered;
}
