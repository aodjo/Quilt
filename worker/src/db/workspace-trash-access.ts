export interface WorkspaceTrashActor {
  workspaceId: string;
  actorId: string;
}

/** Keep workspace authorization in the same statement as archive access. */
export const workspaceTrashOwnerSql = (alias: string) => `${alias}.retention_workspace_id=? AND EXISTS (
  SELECT 1 FROM workspace_members owning
  WHERE owning.workspace_id=${alias}.retention_workspace_id AND owning.user_id=? AND owning.role='owner'
)`;

export const archiveMeta = (alias: string) => `CASE WHEN json_valid(${alias}.page_meta_json)
  THEN ${alias}.page_meta_json ELSE '{}' END`;

/** A move into personal pages must not transfer another person's private page or key. */
export function workspaceTrashPrivateSql(alias: string) {
  const meta = archiveMeta(alias);
  return `json_extract(${meta},'$._databaseRow') IS NULL
    AND json_extract(${meta},'$._databasePrimarySource') IS NULL
    AND json_extract(${meta},'$._databasePrimarySourceChild') IS NULL
    AND NOT EXISTS(SELECT 1 FROM database_owned_sources WHERE source_id=${alias}.page_id) AND (
    json_extract(${meta},'$.ownerId')=? OR (
      COALESCE(json_extract(${meta},'$.wrappedKey'),'')='' AND (
        json_extract(${meta},'$.scope')='team' OR EXISTS (
          SELECT 1 FROM page_permissions grants
          WHERE grants.page_id=${alias}.page_id AND grants.user_id=? AND grants.permission='full'
        )
      )
    )
  )`;
}

export function workspaceTrashOriginalSql(alias: string) {
  const meta = archiveMeta(alias);
  const workspace = `${alias}.retention_workspace_id`;
  const parentGeneration = `COALESCE(json_extract(${meta},'$._pageTreeParentCreatedAt'),json_extract(${meta},'$._databaseCreatedAt'))`;
  return `(CASE json_extract(${meta},'$.scope')
    WHEN 'team' THEN EXISTS(SELECT 1 FROM teams team
      WHERE team.id=json_extract(${meta},'$.teamId') AND team.workspace_id=${workspace})
    WHEN 'personal' THEN EXISTS(SELECT 1 FROM workspace_members owner
      WHERE owner.workspace_id=${workspace} AND owner.user_id=json_extract(${meta},'$.ownerId'))
    ELSE 0 END) AND (
    NULLIF(json_extract(${meta},'$.parentId'),'') IS NULL OR EXISTS (
      SELECT 1 FROM pages_meta parent WHERE parent.id=json_extract(${meta},'$.parentId')
        AND parent.workspace_id=${workspace} AND parent.scope IS json_extract(${meta},'$.scope')
        AND parent.team_id IS json_extract(${meta},'$.teamId')
        AND (parent.scope='team' OR parent.owner_id IS json_extract(${meta},'$.ownerId'))
        AND (${parentGeneration} IS NULL OR parent.created_at=${parentGeneration})
    )
  )`;
}
