import type { DbData, DbProperty } from './database-types';

/** A copied relation can keep its inverse only when the reciprocal schema was copied too. */
export function copyDatabaseRelation(
  sourceId: string,
  property: DbProperty,
  copiedTargetId: string | undefined,
  originalTarget?: Pick<DbData, 'schema'>,
): DbProperty['relation'] {
  if (!property.relation) return undefined;
  const { inversePropertyId, inverseArchiveId, hiddenRowIds: _hidden, ...relation } = property.relation;
  const peer = copiedTargetId && inversePropertyId && !inverseArchiveId
    ? originalTarget?.schema.properties.find(({ id, type }) => id === inversePropertyId && type === 'relation')
    : undefined;
  const selfProperty = relation.databaseId === sourceId && inversePropertyId === property.id;
  return {
    ...relation,
    databaseId: copiedTargetId ?? relation.databaseId,
    ...(!selfProperty && peer?.relation?.databaseId === sourceId &&
      peer.relation.inversePropertyId === property.id && !peer.relation.inverseArchiveId && { inversePropertyId }),
  };
}
