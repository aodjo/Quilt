import { normalizeDatabase } from '../lib/database';
import { containsLinkedView } from '../lib/database-linked';
import type { DbData, DbView } from '../lib/database-types';
import {
  copyWorkspaceAssetUrl, copyWorkspaceDatabase, copyWorkspaceDatabaseView, copyWorkspaceDocument,
  type WorkspaceCopyContentMaps,
} from '../lib/workspace-copy-content';
import type { WorkspaceCopyRequest, WorkspaceCopyResult } from '../lib/workspace-copy-types';
import { parseContent } from '../../../client/src/lib/editor/serialization';
import type { User, UploadBucket } from '../types';
import { DatabaseRowMoveError, snapshot, type DatabaseSnapshot } from './database-row-move';
import { parseLibraryMove, readLibraryDestination, type MoveParameters } from './library-move';
import { copyWorkspaceAssets, discardWorkspaceCopyAssets, usedWorkspaceCopyAssets, workspaceCopyAssetMap } from './workspace-copy-assets';
import {
  commitWorkspaceCopy, readWorkspaceCopyLinks, readWorkspaceCopyReceipt, readWorkspaceCopySource, replayWorkspaceCopy, WorkspaceCopyError,
  workspaceCopyResult, type CopyCommitResult, type WorkspaceCopyEntry, type WorkspaceCopyLink, type WorkspaceCopyReceipt, type WorkspaceCopySource,
} from './workspace-copy-storage';
import {
  planWorkspaceCopyDestinationRows, readWorkspaceCopyLogicalRows, readWorkspaceCopySourceRows, type WorkspaceCopyRoot,
} from './workspace-copy-rows';
import { workspaceActivityActor } from './workspace-activity';

export { WorkspaceCopyError } from './workspace-copy-storage';

export function parseWorkspaceCopy(raw: unknown): WorkspaceCopyRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { ids, targetWorkspaceId, destination, requestId, sourceDatabaseId } = raw as Record<string, unknown>;
  const move = parseLibraryMove({ ids, destination });
  if (!move || typeof targetWorkspaceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(targetWorkspaceId) ||
      typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(requestId) ||
      (sourceDatabaseId !== undefined && (typeof sourceDatabaseId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sourceDatabaseId))))
    return null;
  return { ids: move.ids, destination: move.destination, targetWorkspaceId, requestId, ...(sourceDatabaseId !== undefined && { sourceDatabaseId }) };
}

async function requestFingerprint(request: WorkspaceCopyRequest) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(request)));
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('');
}

function databaseSnapshots(source: readonly WorkspaceCopySource[]) {
  const snapshots = new Map<string, DbData>();
  const pages = new Map(source.map((page) => [page.id, page]));
  for (const page of source) {
    if (page.type === 'database') {
      if (page.bodyType !== 'database' || page.body === null) throw new WorkspaceCopyError('protected');
      let data: DbData;
      try { data = normalizeDatabase(JSON.parse(page.body)); } catch { throw new WorkspaceCopyError('protected'); }
      const linkedPages = new Set<string>();
      for (const row of data.rows) {
        if (!row.pageId || !pages.has(row.pageId)) continue;
        const child = pages.get(row.pageId)!;
        if (child.parentId !== page.id || child.type !== 'doc' || linkedPages.has(child.id)) throw new WorkspaceCopyError('protected');
        linkedPages.add(child.id);
      }
      if (source.some((child) => child.parentId === page.id && !linkedPages.has(child.id) &&
          (child.type !== 'database' || child.sourceHostId !== page.id))) throw new WorkspaceCopyError('protected');
      snapshots.set(page.id, data);
    } else if (page.bodyType !== null && page.bodyType !== 'doc') {
      throw new WorkspaceCopyError('protected');
    }
  }
  return snapshots;
}

function retainedWorkspaceLinks(source: readonly WorkspaceCopySource[], links: WorkspaceCopyLink[], databases: ReadonlyMap<string, DbData>) {
  const byId = new Map(source.map((page) => [page.id, page]));
  const parsed = new Map<string, ReturnType<typeof parseContent>>();
  return links.filter((link) => {
    const host = byId.get(link.pageId);
    if (!databases.has(link.sourceId)) return false;
    if (link.hostKind === 'database') return host?.type === 'database' && host.id !== link.sourceId;
    if (host?.type !== 'doc') return false;
    if (!parsed.has(host.id)) parsed.set(host.id, parseContent(host.body ?? ''));
    return containsLinkedView(parsed.get(host.id)!, link.id);
  });
}

function transformWorkspaceCopy(
  source: readonly WorkspaceCopySource[], links: WorkspaceCopyLink[], placementId: string | null,
  databases: ReadonlyMap<string, DbData>, maps: WorkspaceCopyContentMaps, actorId: string, stamp: number,
) {
  const rowStamp = new Date(stamp).toISOString();
  let appended = 0;
  const entries = source.map<WorkspaceCopyEntry>((page) => {
    const id = maps.pageIds.get(page.id)!;
    const parentId = page.isRoot ? placementId : maps.pageIds.get(page.parentId!);
    if (parentId === undefined) throw new WorkspaceCopyError('protected');
    const data = databases.get(page.id);
    let body: string;
    if (data) {
      const transformed = copyWorkspaceDatabase(data, page.id, maps);
      body = JSON.stringify({
        ...transformed, title: page.title, revision: 0,
        rows: transformed.rows.map((row) => ({
          ...row, createdAt: rowStamp, updatedAt: rowStamp, createdBy: actorId, updatedBy: actorId,
        })),
      });
    } else {
      body = copyWorkspaceDocument(page.body ?? '', maps);
    }
    const icon = page.icon ?? '';
    return {
      id, parentId, type: page.type, title: page.title,
      icon: /^(?:\/|https?:\/\/)/i.test(icon) ? copyWorkspaceAssetUrl(icon, maps) ?? '' : icon,
      cover: page.cover ? copyWorkspaceAssetUrl(page.cover, maps) ?? '' : '',
      order: page.isRoot ? ++appended : page.sortOrder ?? 0,
      isRoot: page.isRoot === 1, body, archivedAt: page.archivedAt,
      ...(page.sourceHostId && { ownedSource: true }),
      ...(page.primaryRetired && { primaryRetired: true }),
    };
  });
  const copiedLinks = links.map<WorkspaceCopyLink>((link) => {
    const id = maps.linkedViewIds.get(link.id)!;
    const data = databases.get(link.sourceId)!;
    const view = copyWorkspaceDatabaseView(JSON.parse(link.viewJson) as DbView, data, link.sourceId, maps);
    return {
      id, sourceId: maps.pageIds.get(link.sourceId)!, pageId: maps.pageIds.get(link.pageId)!,
      viewJson: JSON.stringify({ ...view, id }), requestHash: crypto.randomUUID(), hostKind: link.hostKind,
    };
  });
  return { entries, links: copiedLinks };
}

async function destinationSnapshot(db: D1Database, workspaceId: string, actorId: string, id: string) {
  try {
    return await snapshot(db, id, workspaceId, actorId);
  } catch (error) {
    if (error instanceof DatabaseRowMoveError)
      throw new WorkspaceCopyError(error.code === 'notFound' || error.code === 'forbidden' ? 'invalidDestination' : 'changed');
    throw error;
  }
}

function compatibleTarget(previous: DatabaseSnapshot, fresh: DatabaseSnapshot) {
  const old = previous.page;
  const current = fresh.page;
  return current.createdAt === old.createdAt && current.parentId === old.parentId &&
    current.scope === old.scope && current.teamId === old.teamId && current.ownerId === old.ownerId &&
    (current.title !== old.title || fresh.raw !== previous.raw) &&
    JSON.stringify(fresh.data.schema) === JSON.stringify(previous.data.schema);
}

export async function copyWorkspacePages(
  db: D1Database, bucket: UploadBucket, sourceWorkspace: string, user: User, request: WorkspaceCopyRequest, webOrigin?: string,
): Promise<WorkspaceCopyResult> {
  const { actorId, authorName } = workspaceActivityActor(user);
  const { targetWorkspaceId, destination } = request;
  if (sourceWorkspace === targetWorkspaceId) throw new WorkspaceCopyError('invalidDestination');
  const activeSource = await db.prepare('SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?')
    .bind(sourceWorkspace, actorId).first();
  if (!activeSource) throw new WorkspaceCopyError('forbidden');
  const hash = await requestFingerprint(request);
  const prior = await readWorkspaceCopyReceipt(db, actorId, sourceWorkspace, request.requestId);
  if (prior) return replayWorkspaceCopy(db, actorId, hash, prior);
  const stamp = Date.now();
  const placementId = destination.kind === 'page' ? destination.pageId : destination.kind === 'teamspace' ? destination.teamId
    : destination.kind === 'database' ? destination.databaseId : null;
  const targetParameters: MoveParameters = [actorId, targetWorkspaceId, destination.kind, placementId, '[]', stamp, authorName, null];
  const [target, active] = await Promise.all([
    readLibraryDestination(db, targetParameters),
    db.prepare('SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?').bind(targetWorkspaceId, actorId).first(),
  ]);
  if (!target || !active) throw new WorkspaceCopyError('invalidDestination');
  const logical = request.sourceDatabaseId
    ? await readWorkspaceCopyLogicalRows(db, sourceWorkspace, actorId, request.sourceDatabaseId, request.ids) : undefined;
  const sourceIds = logical?.ids ?? request.ids;
  const source = sourceIds.length ? await readWorkspaceCopySource(db, sourceWorkspace, actorId, sourceIds) : [];
  const sourceRoots = source.filter(({ isRoot }) => isRoot === 1);
  const rootsById = new Map(sourceRoots.map((page) => [page.id, page]));
  if (logical && (sourceRoots.length !== sourceIds.length || sourceRoots.some(({ parentId, type }) =>
    parentId !== request.sourceDatabaseId || type !== 'doc'))) throw new WorkspaceCopyError('changed');
  const requestedIds = new Set(request.ids);
  if (!logical && destination.kind === 'database' && source.some(({ id, type }) => requestedIds.has(id) && type === 'database'))
    throw new WorkspaceCopyError('invalidDestination');
  const [targetDatabase, rowSources] = await Promise.all([
    destination.kind === 'database' ? destinationSnapshot(db, targetWorkspaceId, actorId, destination.databaseId) : undefined,
    logical ?? (destination.kind === 'database' ? readWorkspaceCopySourceRows(db, sourceWorkspace, actorId, sourceRoots) : undefined),
  ]);
  if (targetDatabase && targetDatabase.page.createdAt !== target.createdAt) throw new WorkspaceCopyError('changed');
  const databases = databaseSnapshots(source);
  const [sourceLinks, membership, assetIds] = await Promise.all([
    readWorkspaceCopyLinks(db, source.map(({ id }) => id)),
    db.prepare(`SELECT a.user_id FROM workspace_members a JOIN workspace_members b ON b.user_id=a.user_id
      WHERE a.workspace_id=? AND b.workspace_id=?`).bind(sourceWorkspace, targetWorkspaceId).all<{ user_id: string }>(),
    workspaceCopyAssetMap(db, sourceWorkspace, [
      ...source.flatMap(({ body, icon, cover }) => [body ?? '', icon ?? '', cover ?? '']),
      ...(targetDatabase ? [...(rowSources?.sourceRows.values() ?? [])].map(({ row }) => JSON.stringify(row.cells)) : []),
    ]),
  ]);
  const links = retainedWorkspaceLinks(source, sourceLinks, databases);
  const pageIds = new Map(source.map(({ id }) => [id, crypto.randomUUID()]));
  const rowIds = new Map([...databases].map(([id, data]) => [id, new Map(data.rows.map((row) => [row.id, crypto.randomUUID()]))]));
  const linkedViewIds = new Map(links.map(({ id, sourceId }) => [id, id === sourceId ? pageIds.get(sourceId)! : crypto.randomUUID()]));
  const maps: WorkspaceCopyContentMaps = {
    pageIds, rowIds, linkedViewIds, assetIds, origin: webOrigin, sourceDatabases: databases,
    userIds: new Set(membership.results.map(({ user_id }) => user_id)),
  };
  let transformed: ReturnType<typeof transformWorkspaceCopy>;
  try { transformed = transformWorkspaceCopy(source, links, target.id, databases, maps, actorId, stamp); } catch {
    throw new WorkspaceCopyError('protected');
  }
  const roots: WorkspaceCopyRoot[] = logical ? logical.rows.map((row) => ({
    sourceId: row.id, pageId: row.pageId ? pageIds.get(row.pageId)! : crypto.randomUUID(),
    title: row.pageId ? rootsById.get(row.pageId)!.title : String(row.cells[logical.titleId] ?? ''),
  })) : sourceRoots.map(({ id, title }) => ({ sourceId: id, pageId: pageIds.get(id)!, title }));
  if (logical) {
    const orderByPage = new Map(roots.map(({ pageId }, index) => [pageId, index + 1]));
    for (const entry of transformed.entries) if (entry.isRoot) entry.order = orderByPage.get(entry.id)!;
    logical.rows.forEach(({ pageId }, index) => {
      if (pageId) return;
      const root = roots[index]!;
      transformed.entries.push({ id: root.pageId, parentId: target.id, type: 'doc', title: root.title,
        icon: '', cover: '', order: index + 1, isRoot: true, body: '', archivedAt: null });
    });
  }
  const targetRows = targetDatabase ? planWorkspaceCopyDestinationRows(
    targetDatabase.data, roots, rowSources!.sourceRows, maps, actorId, stamp,
  ) : undefined;
  const freshAssets = new Map([...assetIds].map(([old, fresh]) => [fresh, old]));
  const references = [
    ...transformed.entries.flatMap(({ body, icon, cover }) => [body, icon, cover]),
    ...transformed.links.map(({ viewJson }) => viewJson),
    ...(targetRows?.map(({ cells }) => JSON.stringify(cells)) ?? []),
  ];
  const used = new Set(references.flatMap((text) => [...usedWorkspaceCopyAssets(text, freshAssets)]));
  const referencedMembers = membership.results.flatMap(({ user_id }) =>
    user_id !== actorId && references.some((text) => text.includes(JSON.stringify(user_id))) ? [user_id] : [],
  );
  const assets = new Map([...used].map((freshKey) => [freshAssets.get(freshKey)!, freshKey]));
  const copies: CopyCommitResult[] = roots.map(({ sourceId, pageId }, index) => ({
    sourceId, pageId, pageCreatedAt: stamp,
    ...(targetDatabase && { rowId: targetRows![index]!.id, databaseId: targetDatabase.page.id,
      databaseCreatedAt: targetDatabase.page.createdAt }),
  }));
  const newRows = new Set(targetRows?.map(({ id }) => id));
  const newPages = new Set(targetRows?.map(({ pageId }) => pageId));

  let committed = false;
  let safeToDiscard = true;
  try {
    try { await copyWorkspaceAssets(db, bucket, actorId, targetWorkspaceId, assets); } catch {
      throw new WorkspaceCopyError('attachment');
    }
    let destinationDatabase = targetDatabase;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        if (destinationDatabase?.data.rows.some(({ id, pageId }) => newRows.has(id) || newPages.has(pageId)))
          throw new WorkspaceCopyError('changed');
        committed = await commitWorkspaceCopy(db, user, {
          ids: sourceIds, requestId: request.requestId, requestHash: hash, sourceWorkspace,
          target, targetParameters, source, sourceRowParents: rowSources?.parents ?? [],
          ...(destinationDatabase && { targetRows: { snapshot: destinationDatabase, rows: targetRows! } }),
          sourceLinks: links, entries: transformed.entries, links: transformed.links,
          assets, copies, stamp, referencedMembers,
        });
      } catch (error) {
        // A binding failure can follow a successful commit. Keep the assets if
        // a receipt cannot confirm which copy was registered.
        let observed: WorkspaceCopyReceipt | null;
        try { observed = await readWorkspaceCopyReceipt(db, actorId, sourceWorkspace, request.requestId); } catch {
          safeToDiscard = false;
          throw error;
        }
        if (observed) {
          committed = (JSON.parse(observed.copies) as CopyCommitResult[])[0]?.pageId === copies[0]?.pageId;
          return replayWorkspaceCopy(db, actorId, hash, observed);
        }
        if (!String(error).includes('malformed JSON')) throw error;
        if (destinationDatabase) {
          const current = await destinationSnapshot(db, targetWorkspaceId, actorId, destinationDatabase.page.id);
          if (compatibleTarget(destinationDatabase, current)) {
            destinationDatabase = current;
            continue;
          }
        }
        throw new WorkspaceCopyError('changed');
      }
      if (committed) return workspaceCopyResult(copies);
      const receipt = await readWorkspaceCopyReceipt(db, actorId, sourceWorkspace, request.requestId);
      if (receipt) return replayWorkspaceCopy(db, actorId, hash, receipt);
      throw new WorkspaceCopyError('changed');
    }
    throw new WorkspaceCopyError('changed');
  } finally {
    if (!committed && safeToDiscard && assets.size) {
      try { await discardWorkspaceCopyAssets(db, bucket, [...assets.values()], actorId, targetWorkspaceId); } catch {
        // Retain private metadata when storage cleanup is unavailable.
      }
    }
  }
}
