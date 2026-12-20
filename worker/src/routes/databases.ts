import { refreshRoom } from '../lib/live-routing';
import { DatabaseRowMoveError, moveDatabaseRows, parseDatabaseRowMove, redoDatabaseRowMove } from '../db/database-row-move';
import { undoDatabaseRowMove } from '../db/database-row-move-undo';
import { databaseGroupingPeople, unavailableDatabasePeople } from '../db/database-people';
import {
  canCreateDatabaseRelation, canLinkCreatedRelationToRow, checkedRelationCreateReceipt, databaseRelationCreateReceipt,
  databaseRelationWriteGuard, isDatabaseRelationCreateConflict,
} from '../db/database-relation-create';
import { Hono, type Context } from 'hono';
import { customAlphabet } from 'nanoid';
import type { AppEnv, Page } from '../types';
import {
  DATABASE_FORM_SUBMISSION_ACCESS,
  DATABASE_ROW_LAYOUT_FIELDS,
  DATABASE_VIEW_TYPES,
  databaseSortPropertyAllowed,
  databaseRelationDisplayPropertyAllowed,
  isDatabaseViewRowOrderMutation,
  supportsNestedSubItems,
  withDefaultSubItemFilter,
  MAX_BUTTON_CONFIRMATION_LENGTH,
  type DbData,
  type DbFormAudience,
  type DbFormEmailPreference,
  type DbFormPropertySnapshot,
  type DbFormReference,
  type DbFormSharing,
  type DbFormSubmissionAccess,
  type DbFormSubmissionPage,
  type DbFormSubmitResult,
  type DbButtonCreatePage,
  type DbButtonCreatedItem,
  type DbButtonEdit,
  type DbButtonEditMode,
  type DbButtonEditPages,
  type DbButtonOpenTarget,
  type DbButtonPageReference,
  type DbButtonSettings,
  type DbButtonVariable,
  type DbDeletedProperty,
  MAX_DATABASE_PROPERTY_NAME_LENGTH,
  type DbLinkedPropertyOperation,
  type DbMutation,
  type DbProperty,
  type DbRelationCreateRequest,
  type DbRelationCreateResult,
  type DbRow,
  type DbRowHistoryResult,
  type DbRowLayoutTab,
  type DbValue,
  type DbView,
} from '../lib/database-types';
import {
  normalizeDatabase,
  databaseButtonForRun,
  databaseFormResponseCells,
  applyDatabaseConditionalColorOperation,
  applyDatabaseMutation,
  databaseBulkRowCopyGroups,
  databaseRowCopies,
  DatabaseConditionalColorConflictError,
  DatabaseFormPropertyConflictError,
  DatabaseStructureLockedError,
  DatabaseTableRowGroupMoveConflictError,
  DatabaseRelationDisplayConflictError,
  dependencySettingsForSchema,
  DatabaseValidationError,
  databaseRelationLimitsAllowChanges,
  materializeTemplateContent,
  normalizeBulkDatabaseRowIds,
  normalizeDatabasePaste,
  normalizeDatabaseHistoryId,
  projectDatabaseRowLayoutTabs,
  projectDatabaseStructureLock,
  projectDatabaseTemplates,
  projectTemplateRow,
  resolveDatabaseRowTemplate,
  structureLockedFor,
  validateLinkedDatabaseView,
  validateButtonPageSelection,
  validateTemplateContent,
} from '../lib/database';
import {
  databaseFormResponseQuestions, databaseFormResponseSchema, supportsPublicFormQuestion, visibleDatabaseFormQuestions, withoutDatabaseFormSharing,
} from '../lib/database-form';
import { formPeopleAreSelectable, formPeoplePreconditions, formPersonIds, recordedFormPeople, searchFormPeople } from '../db/database-form-people';
import { formPropertyHistoryStatements, readFormPropertyHistory, snapshotFormPropertyChanges } from '../db/database-form-property-history';
import { formCoverImage, formImageAsset } from '../lib/database-form-appearance';
import { serveUpload, uploadExtension } from '../lib/r2';
import { searchPlaces } from '../lib/place-search';
import { formEmailAvailable, formEmailCopy } from '../lib/database-form-email';
import {
  addFormEmailSubscription, hasFormEmailSubscription, recordFormEmailCopies, removeFormEmailSubscription, type FormEmailCopy,
} from '../db/database-form-email';
import {
  formResponsePreconditions, PUBLIC_FORM_RESPONSE_LIMIT, readDatabaseFormSharing, readPublicDatabaseForm,
  recordDatabaseFormCopySharing, recordPublicFormResponse, saveDatabaseFormSharing, workspaceFormAdmission,
  type DatabaseFormAdmission, type DatabaseFormSharingRow,
} from '../db/database-form-sharing';
import {
  formSubmissionEditPreconditions, formSubmissionScope, recordFormSubmission,
  type DatabaseFormSubmissionEdit, type DatabaseFormSubmissionGrant,
} from '../db/database-form-submissions';
import {
  commitFormUploads, finishFormUpload, formUploadPreconditions, formUploadsReady, reserveFormUpload,
  type FormUploadCommit, type FormUploadTarget,
} from '../db/database-form-files';
import { formUploadKey, isFormFileKey, MAX_FORM_FILE_BYTES, MAX_FORM_FILES_PER_QUESTION } from '../lib/database-form-files';
import { pruneDependencyLinks } from '../lib/database-dependencies';
import { databaseUniqueId, parseDatabaseUniqueId } from '../lib/database-unique-id';
import { applyDatabaseRowHistory, databaseBoardMoveHistoryDiff, databaseRowHistoryDiff, databaseRowParentHistoryDiff, databaseViewOrderHistoryDiff, DatabaseRowHistoryConflictError } from '../lib/database-row-history';
import {
  databaseRowHistoryEntry,
  databaseRowHistoryPrecondition,
  databaseRowHistoryRequest,
  databaseRowHistoryStatements,
  readDatabaseRowHistoryDiff,
  type DatabaseRowHistoryWrite,
} from '../db/database-row-history';
import { projectPublicDatabaseView } from '../lib/database-public-view';
import { projectDatabaseRelationDisplay } from '../lib/database-relation-display';
import {
  DatabaseReciprocalRelationConflict, planReciprocalRelationEdits, reconcileReciprocalRelationValues,
  reciprocalRelationCellsChanged, reciprocalRelationSchemaUnchanged,
  type ReciprocalRelationDataset,
} from '../lib/database-reciprocal-relations';
import { copyDatabaseRelation } from '../lib/database-relation-copy';
import { projectMissingDatabaseRelationRows } from '../lib/database-relation-availability';
import { databaseDateFilterContextFromHeaders } from '../lib/database-date-filter';
import {
  canCommentOnProperty, supportsPropertyComments, type DatabaseRowPropertyCommentTarget,
} from '../lib/database-property-comments';
import { databaseRowLayoutTabRelation, databaseRowLayoutTabRows } from '../lib/database-row-layout';
import { databaseCalendarDateProperties, evaluateDatabase, evaluateDatabaseButtonValues } from '../lib/database-formula';
import { renderDatabaseButtonMessage } from '../lib/database-button-message';
import { databaseButtonCreations, databaseButtonExecution, databaseButtonOpenings, databaseButtonRowEdits, databaseButtonUsesSequence } from '../lib/database-button';
import { compileFilterExpressions, filterConditions } from '../lib/database-filters';
import { matchesDatabaseFilter } from '../lib/database-filter-match';
import { databaseRowValue, projectChartGroupScopes } from '../lib/database-chart';
import { canUseDashboardView, localDashboardWidgets } from '../lib/database-dashboard';
import { conditionalColorUsesPeople, projectDatabaseConditionalColors } from '../lib/database-conditional-colors';
import { projectDatabaseGroupSettings } from '../lib/database-grouping';
import { getPage, getPageContent } from '../db/pages';
import {
  commitDatabaseDuplicate,
  databaseDuplicateCanReadReferences,
  databaseDuplicateDocumentViews,
  databaseDuplicateReceipt,
  databaseDuplicateSourceDocuments,
  databaseDuplicateTopology,
  type DatabaseDuplicateDocument,
  type DatabaseDuplicateRequest,
  type DatabaseDuplicateView,
} from '../db/database-duplicate';
import { copiedRowDocument, databaseDuplicateSubtree } from '../db/database-duplicate-subtree';
import { workspaceRole } from '../db/workspaces';
import { DatabaseMoveError, moveDatabase } from '../db/database-move';
import { recordWorkspaceActivity, workspaceActivityActor } from '../db/workspace-activity';
import { recordPageEditor } from '../db/page-editors';
import {
  databaseHostedViewCount, databasePrimarySourceRetired, insertOwnedDatabaseSource, ownedDatabaseSourceHost, retiredPrimarySourceSql,
} from '../db/database-owned-sources';
import {
  commitDatabaseSourceMove, databaseSourceDestinationBlocks, DatabaseSourceMoveConflict, databaseSourceMoveReceipt,
  type DatabaseSourceMoveView, type DatabaseSourceMoveWrite,
} from '../db/database-source-move';
import { LibraryPageActionError, trashDatabasePrimarySource, trashOwnedSource } from '../db/library-page-actions';
import { initialDatabaseData } from '../lib/page-creation';
import { DatabaseBlockConflict, readDatabaseBlockDocument } from '../lib/database-block';
import { flattenDocumentBlocks, isDocumentBlockId } from '../lib/document-blocks';
import { databaseRowCreatorStatements } from '../db/page-creators';
import { databaseArchivedRowIds, pageArchiveExistsSql } from '../db/page-archives';
import { canReadButtonDependencies, recordButtonNotifications, recordPersonAssignments } from '../db/inbox';
import {
  deletedDatabaseProperty,
  deletedPropertyPurgeTargets,
  detachPurgedInversesInTrash,
  type PurgedInverse,
  databasePropertyTrashRelationCells,
  type DatabasePropertyTrashRelationCell,
  deletedDatabasePropertyBytes,
  hasReservedDatabaseProperties,
  isPropertyDeletionId,
  listDeletedDatabaseProperties,
  MAX_DELETED_DATABASE_PROPERTY_BYTES,
  newlyArchivedProperties,
  propertyArchivePreconditions,
  type DatabasePropertyArchivePlans,
  propertyArchiveStatements,
  prepareDeletedPropertiesPurge,
  purgeDeletedDatabaseProperties,
} from '../db/database-deleted-properties';
import { restoreDatabaseProperty } from '../lib/database-deleted-properties';
import { getUserById } from '../db/users';
import { linkPermission, linkPermissionRankQuery, pagePermission, pagePermissionRankQuery, permissionRank } from '../db/permissions';
import { appendLinkedViewToDocument } from '../db/linked-views';
import {
  getTemplateRepeat,
  projectTemplateRepeat,
  removeTemplateRepeatSlot,
  templateRepeatSlot,
  templateRepeatSlotValues,
  templateRepeatSourceGate,
  templateRepeatSourceValues,
  type StoredTemplateRepeat,
} from '../db/database-template-repeats';
import {
  containsLinkedView,
  isLinkedViewId,
  linkedViewForCurrentSchema,
  LinkedDatabaseBlockPendingError,
  LINKED_VIEW_INSERT,
  linkedViewInsertValues,
  visibleDatabaseSourceViews,
  type DatabaseSourceView,
} from '../lib/database-linked';
import { parseContent } from '../../../client/src/lib/editor/serialization';
import {
  nextTemplateOccurrence,
  normalizeTemplateRepeatSettings,
  type DbTemplateRepeatSettings,
} from '../lib/database-recurrence';

export const databaseRouter = new Hono<AppEnv>();
export const publicDatabaseFormRouter = new Hono<AppEnv>();
export const databaseLinkTabRouter = new Hono<AppEnv>();
const newId = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 22);
class HttpError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 413 | 429,
  ) {
    super(message);
  }
}
const deny = (message: string, status: HttpError['status'] = 400): never => {
  throw new HttpError(message, status);
};
const titleProperty = (data: DbData) =>
  data.schema.properties.find((property) => property.type === 'title')!;
const rowTitle = (data: DbData, row: DbRow) => String(row.cells[titleProperty(data).id] ?? '');
const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
async function readBody(c: Context<AppEnv>): Promise<unknown> {
  const body = await c.req.text();
  if (new TextEncoder().encode(body).byteLength > 4 * 1024 * 1024)
    return deny('Database is too large');
  try {
    return JSON.parse(body);
  } catch {
    return deny('Invalid JSON');
  }
}
async function allowed(c: Context<AppEnv>, databaseId: string, write = false): Promise<Page> {
  const page = await getPage(c.env.DB, databaseId);
  if (!page) return deny('Database not found', 404);
  if (permissionRank(await pagePermission(c.env.DB, c.get('userId'), page)) < (write ? 3 : 1))
    return deny('Access denied', 403);
  if (page.type !== 'database') return deny('Database not found', 404);
  if (page.wrappedKey) return deny('Encrypted databases cannot be edited by the server', 409);
  return page;
}
async function stored(db: D1Database, page: Page, resolveTitles = true) {
  const content = await getPageContent(db, page.id);
  if (!content || content.type !== 'database') return deny('Database content not found', 404);
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.content);
  } catch {
    return deny('Stored database is invalid', 409);
  }
  try {
    const data = { ...normalizeDatabase(parsed), title: page.title };
    const ids = data.rows.flatMap((row) => (row.pageId ? [row.pageId] : []));
    if (resolveTitles && ids.length) {
      const children = await db.prepare(
        "SELECT id,title FROM pages_meta WHERE parent_id=? AND workspace_id IS ? AND type='doc' AND wrapped_key IS NULL AND id IN(SELECT value FROM json_each(?))",
      )
        .bind(page.id, page.workspaceId ?? null, JSON.stringify(ids))
        .all<{ id: string; title: string }>();
      const titles = new Map(children.results.map((child) => [child.id, child.title]));
      const property = titleProperty(data).id;
      for (const row of data.rows)
        if (row.pageId && titles.has(row.pageId)) row.cells[property] = titles.get(row.pageId)!;
    }
    const token = parsed && typeof parsed === 'object' && '_commit' in parsed && typeof parsed._commit === 'string'
      ? parsed._commit : null;
    return { raw: content.content, content, data, token };
  } catch (error) {
    return deny(error instanceof Error ? error.message : 'Stored database is invalid', 409);
  }
}

/** The row page's comment role is checked by its caller. Resolve its property without exposing its parent. */
export async function databaseRowPropertyCommentTarget(
  db: D1Database,
  page: Page,
  actorId: string,
  propertyId: string,
): Promise<DatabaseRowPropertyCommentTarget | undefined> {
  if (page.type !== 'doc' || !page.parentId || page.wrappedKey) return;
  const database = await getPage(db, page.parentId);
  if (database?.type !== 'database' || database.wrappedKey || database.workspaceId !== page.workspaceId ||
      !(await pagePermission(db, actorId, database))) return;
  try {
    const { data } = await stored(db, database, false);
    const row = data.rows.find(({ pageId }) => pageId === page.id);
    const property = data.schema.properties.find(({ id }) => id === propertyId);
    if (row && property && canCommentOnProperty(row, property))
      return { databaseId: database.id, revision: data.revision };
  } catch (error) {
    if (error instanceof HttpError) return;
    throw error;
  }
}
async function relatedDatabase(
  db: D1Database,
  actorId: string,
  page: Page,
  targetId: string,
): Promise<DbData | null> {
  return (await readRelatedDatabase(db, actorId, page, targetId))?.data ?? null;
}
async function readRelatedDatabase(
  db: D1Database, actorId: string, page: Page, targetId: string,
) {
  const target = await getPage(db, targetId);
  if (
    !target ||
    target.type !== 'database' ||
    target.wrappedKey ||
    target.workspaceId !== page.workspaceId ||
    !(await pagePermission(db, actorId, target)) ||
    await databasePrimarySourceRetired(db, target)
  )
    return null;
  try {
    return { page: target, ...await stored(db, target) };
  } catch {
    return null;
  }
}

async function readableRowLayoutTabIds(
  hostId: string,
  tabs: DbRowLayoutTab[],
  resolve: (id: string) => Promise<DbData | null>,
  includeInvalidRelations = false,
): Promise<Set<string>> {
  const sources = new Map<string, Promise<DbData | null>>();
  const ids = await Promise.all(tabs.map(async (tab) => {
    if (!sources.has(tab.sourceId)) sources.set(tab.sourceId, resolve(tab.sourceId));
    const source = await sources.get(tab.sourceId);
    return source?.views.some(({ id, type }) => id === tab.viewId && canUseDashboardView(type)) &&
      (includeInvalidRelations || !tab.relationPropertyId || databaseRowLayoutTabRelation(source, hostId, tab.relationPropertyId))
      ? [tab.id]
      : [];
  }));
  return new Set(ids.flat());
}

async function linkReadableDatabase(db: D1Database, id: string, host?: Page): Promise<Page | null> {
  const page = await getPage(db, id);
  return page?.type === 'database' && !page.wrappedKey &&
    (!host || host.workspaceId === page.workspaceId) && await linkPermission(db, page)
    ? page
    : null;
}

async function readLinkTabSource(db: D1Database, host: Page, id: string, resolveTitles = true) {
  const page = id === host.id ? host : await linkReadableDatabase(db, id, host);
  if (!page) return null;
  try {
    const { data } = await stored(db, page, resolveTitles);
    if (resolveTitles) {
      const archivedRowIds = await databaseArchivedRowIds(db, page, data.rows);
      if (archivedRowIds.length) data.archivedRowIds = archivedRowIds;
    }
    return { page, data };
  } catch (error) {
    if (error instanceof HttpError) return null;
    throw error;
  }
}

export async function linkRowDatabaseId(db: D1Database, page: Page): Promise<string | undefined> {
  if (page.type !== 'doc' || page.wrappedKey || !page.parentId) return;
  const host = await linkReadableDatabase(db, page.parentId, page);
  const loaded = host && (await readLinkTabSource(db, host, host.id, false));
  if (loaded?.data.rows.some(({ pageId }) => pageId === page.id)) return loaded.page.id;
}

databaseLinkTabRouter.use('/:id/database-tabs/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  return next();
});

databaseLinkTabRouter.get('/:id/database-tabs', async (c) => {
  try {
    const db = c.env.DB;
    const host = await linkReadableDatabase(db, c.req.param('id'));
    const loaded = host && await readLinkTabSource(db, host, host.id, false);
    if (!host || !loaded) return deny('Database link not found', 404);
    const { data } = loaded;
    if (!data.rowLayoutTabs?.enabled) return c.json({});
    const readable = await readableRowLayoutTabIds(host.id, data.rowLayoutTabs.tabs, async (id) =>
      id === host.id ? data : (await readLinkTabSource(db, host, id, false))?.data ?? null);
    const { rowLayoutTabs } = projectDatabaseRowLayoutTabs(data, ({ id }) => readable.has(id));
    return c.json({ rowLayoutTabs });
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseLinkTabRouter.get('/:id/database-tabs/:tabId', async (c) => {
  try {
    const dateContext = databaseDateFilterContextFromHeaders(c.req.raw.headers);
    const db = c.env.DB;
    const host = await linkReadableDatabase(db, c.req.param('id'));
    const loaded = host && await readLinkTabSource(db, host, host.id);
    const tab = loaded?.data.rowLayoutTabs?.enabled
      ? loaded.data.rowLayoutTabs.tabs.find(({ id }) => id === c.req.param('tabId'))
      : undefined;
    if (!host || !loaded || !tab) return deny('Database tab link not found', 404);
    const source = tab.sourceId === host.id ? loaded : await readLinkTabSource(db, host, tab.sourceId);
    const view = source?.data.views.find(({ id, type }) => id === tab.viewId && canUseDashboardView(type));
    if (!source || !view) return deny('Database tab link not found', 404);
    let selection: Map<string, string[]> | undefined;
    if (tab.relationPropertyId) {
      const rowId = c.req.query('row');
      const property = databaseRowLayoutTabRelation(source.data, host.id, tab.relationPropertyId);
      if (!rowId || !loaded.data.rows.some(({ id }) => id === rowId) || !property)
        return deny('Database tab link not found', 404);
      const matches = databaseRowLayoutTabRows(source.data, property.id, rowId);
      selection = new Map([[rowId, matches.map(({ id }) => id)]]);
    }
    const { data } = await projectPublicDatabaseView(source.page.id, source.data, view, async (id) =>
      id === host.id ? loaded.data : (await readLinkTabSource(db, source.page, id))?.data ?? null, selection, { dateContext });
    return c.json({ sourceId: source.page.id, data });
  } catch (error) {
    return errorResponse(c, error);
  }
});

async function preserveUnreadableRowLayoutTabs(
  db: D1Database,
  actorId: string,
  page: Page,
  previous: DbData,
  requested: DbData,
): Promise<void> {
  const old = previous.rowLayoutTabs?.tabs ?? [];
  if (!old.length) return;
  const readable = await readableRowLayoutTabIds(page.id, old, async (id) =>
    id === page.id ? previous : relatedDatabase(db, actorId, page, id), true);
  if (readable.size === old.length) return;

  const omitted = new Map(old.filter(({ id }) => !readable.has(id)).map((tab) => [tab.id, tab]));
  const replacements = (requested.rowLayoutTabs?.tabs ?? []).filter((tab) => {
    const stored = omitted.get(tab.id);
    if (!stored) return true;
    if (!equal(stored, tab)) deny('Row layout tab is not accessible', 403);
    return false;
  });
  let replacement = 0;
  const tabs = old.flatMap((tab) => {
    if (omitted.has(tab.id)) return [tab];
    const entry = replacements[replacement];
    if (!entry) return [];
    replacement++;
    return [entry];
  });
  requested.rowLayoutTabs = {
    enabled: requested.rowLayoutTabs?.enabled ?? false,
    tabs: [...tabs, ...replacements.slice(replacement)],
  };
}

async function loadDatabaseFormulaGraph(
  c: Context<AppEnv>, page: Page, data: DbData, relatedUpdates?: ReadonlyMap<string, DbData>,
  onRead?: (snapshot: ButtonFormulaRead) => void,
) {
  const related: Record<string, DbData> = { [page.id]: data };
  const relatedPages = new Map([[page.id, page]]);
  const queue = [data],
    attempted = new Set([page.id]);
  // Resolve nested formula/rollup dependencies under the same viewer's ACL.
  // Count denied/missing targets too, so a hostile graph cannot amplify reads.
  for (let cursor = 0; cursor < queue.length && cursor < 32; cursor++) {
    for (const prop of queue[cursor]!.schema.properties)
      if (prop.relation) {
        const targetId = prop.relation.databaseId;
        if (attempted.has(targetId) || attempted.size >= 32) continue;
        attempted.add(targetId);
        let target = relatedUpdates?.get(targetId);
        if (!target) {
          const snapshot = await readRelatedDatabase(c.env.DB, c.get('userId'), page, targetId);
          if (snapshot) {
            target = snapshot.data;
            relatedPages.set(targetId, snapshot.page);
            onRead?.({
              id: targetId, createdAt: snapshot.page.createdAt, updatedAt: snapshot.content.updatedAt, token: snapshot.token,
            });
          }
        }
        if (target) {
          related[targetId] = target;
          queue.push(target);
        }
      }
  }
  return { related, attempted, relatedPages };
}

function relationCreateWorkspaceMatches(c: Context<AppEnv>, page: Page) {
  const workspace = c.get('workspaceId');
  return workspace === undefined || page.workspaceId === workspace;
}

async function relationCreatePermissions(
  c: Context<AppEnv>, source: Page, data: DbData, relatedPages: ReadonlyMap<string, Page>,
) {
  if (!c.get('sessionId') || !relationCreateWorkspaceMatches(c, source)) return;
  const relations = data.schema.properties.flatMap(({ id, relation }) => {
    const target = relation && relatedPages.get(relation.databaseId);
    return target ? [{ id, target }] : [];
  });
  const db = c.env.DB, actorId = c.get('userId');
  if (!relations.length || !await canCreateDatabaseRelation(db, source, actorId)) return;
  const writable = new Map([[source.id, Promise.resolve(true)]]);
  const permissions = await Promise.all(relations.map(async ({ id, target }) => {
    if (!writable.has(target.id)) writable.set(target.id, canCreateDatabaseRelation(db, target, actorId));
    return await writable.get(target.id) ? [id, true] as const : undefined;
  }));
  const allowed = permissions.filter((item) => item !== undefined);
  return allowed.length ? Object.fromEntries(allowed) : undefined;
}

async function decorate(
  c: Context<AppEnv>,
  page: Page,
  data: DbData,
  includeTemplates = true,
  source = data,
  relatedUpdates?: ReadonlyMap<string, DbData>,
): Promise<DbData> {
  const { related, attempted, relatedPages } = await loadDatabaseFormulaGraph(c, page, data, relatedUpdates);
  const options: NonNullable<DbData['relationOptions']> = {};
  for (const prop of data.schema.properties)
    if (prop.relation) {
      const target = related[prop.relation.databaseId];
      if (target)
        options[prop.id] = target.rows.map((row) => ({ id: row.id, title: rowTitle(target, row) }));
    }
  const permission = await pagePermission(c.env.DB, c.get('userId'), page);
  if (!permission) deny('Access denied', 403);
  const editor = permissionRank(permission) >= permissionRank('edit');
  const createPermissions = editor ? relationCreatePermissions(c, page, data, relatedPages) : undefined;
  const groupIds = new Set(data.views.flatMap((view) => [
    view.groupSettings?.propertyId,
    view.subGroupSettings?.propertyId,
  ]));
  const colorIds = new Set(data.views.flatMap((view) =>
    view.conditionalColors?.map(({ condition }) => condition.propertyId) ?? []));
  const peopleProperties = data.schema.properties.filter((property) =>
    conditionalColorUsesPeople(property) && (groupIds.has(property.id) || colorIds.has(property.id)),
  );
  const peopleIds = new Set<string>();
  const authenticated = !!c.get('sessionId');
  if (!authenticated) data = localDashboardWidgets(data, page.id);
  let peopleDirectory: ReturnType<typeof databaseGroupingPeople> | undefined;
  const readPeople = () => peopleDirectory ??= databaseGroupingPeople(c.env.DB, c.get('userId'), page.workspaceId ?? null);
  if (peopleProperties.length) {
    const people = await readPeople();
    for (const property of peopleProperties) options[property.id] = people;
    if (authenticated) for (const { id, title } of people) {
      peopleIds.add(id);
      peopleIds.add(title);
    }
  }
  const rowIcons: Record<string, string> = {};
  const feedAuthors: Record<string, string> = {};
  if (authenticated && data.views.some((view) => view.type === 'feed')) {
    const ids = [...new Set(data.rows.flatMap(({ createdBy }) => createdBy ? [createdBy] : []))];
    if (ids.length) {
      const authors = await c.env.DB.prepare(
        "SELECT id, COALESCE(NULLIF(name,''), username) AS name FROM users WHERE id IN (SELECT value FROM json_each(?))",
      ).bind(JSON.stringify(ids)).all<{ id: string; name: string }>();
      Object.assign(feedAuthors, Object.fromEntries(authors.results.map(({ id, name }) => [id, name])));
    }
  }
  const childIds = data.rows.flatMap((row) => (row.pageId ? [row.pageId] : []));
  if (
    childIds.length &&
    data.views.some((view) => (view.type === 'table' || view.type === 'feed') && view.showPageIcons !== false)
  ) {
    const children = await c.env.DB.prepare(
      "SELECT id,icon FROM pages_meta WHERE parent_id=? AND workspace_id IS ? AND type='doc' AND wrapped_key IS NULL AND scope IN ('personal','team') AND icon<>'' AND id IN(SELECT value FROM json_each(?))",
    )
      .bind(page.id, page.workspaceId ?? null, JSON.stringify(childIds))
      .all<{ id: string; icon: string }>();
    const icons = new Map(children.results.map((child) => [child.id, child.icon]));
    for (const row of data.rows) {
      const icon = row.pageId && icons.get(row.pageId);
      if (icon) rowIcons[row.id] = icon;
    }
  }
  const readableTabs = await readableRowLayoutTabIds(page.id, data.rowLayoutTabs?.tabs ?? [], async (id) => {
    if (id === page.id) return source;
    return related[id] ?? (attempted.has(id) ? null : relatedDatabase(c.env.DB, c.get('userId'), page, id));
  }, editor);
  const archivedRowIds = await databaseArchivedRowIds(c.env.DB, page, data.rows);
  const relationDisplayTargets = new Set<string>();
  let displayPeople = false;
  for (const { relation } of data.schema.properties) {
    if (!relation?.displayPropertyIds?.length) continue;
    const target = related[relation.databaseId];
    if (!target) continue;
    relationDisplayTargets.add(relation.databaseId);
    if (authenticated) for (const field of target.schema.properties) {
      if (!relation.displayPropertyIds.includes(field.id)) continue;
      if (field.type === 'person') displayPeople = true;
      if (field.relation && related[field.relation.databaseId]) relationDisplayTargets.add(field.relation.databaseId);
    }
  }
  const displayRelated = { ...related };
  await Promise.all([...relationDisplayTargets].map(async (id) => {
    const target = related[id];
    const relatedPage = relatedPages.get(id) ?? await getPage(c.env.DB, id);
    if (!target || !relatedPage) {
      delete displayRelated[id];
      return;
    }
    displayRelated[id] = { ...target, archivedRowIds: id === page.id ? archivedRowIds :
      await databaseArchivedRowIds(c.env.DB, relatedPage, target.rows) };
  }));
  const writableRelations = await createPermissions;
  const projected = projectDatabaseConditionalColors(projectDatabaseGroupSettings(projectChartGroupScopes({
    ...projectDatabaseTemplates(
      projectDatabaseStructureLock(projectDatabaseRowLayoutTabs(data, ({ id }) => readableTabs.has(id)), editor ? c.get('userId') : undefined),
      includeTemplates && editor,
    ),
    ...evaluateDatabase(data, related),
    ...(!editor && {
      schema: { properties: data.schema.properties.map((property) =>
        property.type === 'button' && property.button ? { ...property, button: { label: property.button.label } } : property) },
    }),
    ...(archivedRowIds.length && { archivedRowIds }),
    relationOptions: options,
    relationCreatePermissions: writableRelations,
    rowIcons,
    ...(Object.keys(feedAuthors).length && { feedAuthors }),
    permission: permission!,
  })), { relatedRows: options, people: authenticated ? peopleIds : undefined });
  const displayed = projectDatabaseRelationDisplay(projected, displayRelated, {
    isPublic: !authenticated, includeDisplayOrder: authenticated && editor, sourceId: page.id,
    people: displayPeople ? await readPeople() : undefined,
  });
  return projectMissingDatabaseRelationRows(displayed, source === data ? related : { ...related, [page.id]: source },
    { isPublic: !authenticated });
}
async function validateReferences(
  db: D1Database,
  actorId: string,
  page: Page,
  next: DbData,
  previous: DbData,
  rows = next.rows,
  plannedDatabases?: ReadonlyMap<string, DbData>,
  restoredRelations?: ReadonlySet<string>,
) {
  const oldRows = new Map(previous.rows.map((row) => [row.id, row]));
  const oldTemplates = new Map(previous.templates?.map((entry) => [entry.id, entry]));
  const cells = [
    ...rows.map((row) => ({ current: row.cells, previous: oldRows.get(row.id)?.cells })),
    ...(next.templates ?? []).map((template) => ({
      current: template.cells,
      previous: oldTemplates.get(template.id)?.cells,
    })),
  ];
  for (const template of next.templates ?? [])
    if (oldTemplates.get(template.id)?.content !== template.content)
      validateTemplateContent(template.content);
  const targets = new Map<string, DbData | null>();
  const resolveTarget = async (targetId: string) => {
    const planned = plannedDatabases?.get(targetId);
    if (planned) return planned;
    if (!targets.has(targetId)) targets.set(targetId, await relatedDatabase(db, actorId, page, targetId));
    return targets.get(targetId)!;
  };
  for (const dashboard of next.views) {
    const previousView = previous.views.find(({ id }) => id === dashboard.id);
    const saved = previousView?.dashboard;
    const known = new Set(saved?.flatMap(({ widgets }) => widgets.map(({ sourceId, viewId }) => JSON.stringify([sourceId, viewId]))));
    for (const widget of dashboard.dashboard?.flatMap(({ widgets }) => widgets) ?? []) {
      if (known.has(JSON.stringify([widget.sourceId, widget.viewId]))) continue;
      const target = !widget.sourceId || widget.sourceId === page.id ? next : await resolveTarget(widget.sourceId);
      if (!target?.views.some(({ id, type }) => id === widget.viewId && canUseDashboardView(type)))
        deny('Dashboard widget view is unavailable', 403);
    }
    const oldFilters = new Map(previousView?.dashboardFilters?.map((rule) => [rule.condition.id, rule]));
    const widgetSources = new Set(dashboard.dashboard?.flatMap(({ widgets }) => widgets.map(({ sourceId }) => sourceId ?? page.id)));
    for (const rule of dashboard.dashboardFilters ?? []) {
      if (rule.scope !== 'source' || equal(rule, oldFilters.get(rule.condition.id))) continue;
      const databaseId = rule.sourceId ?? page.id;
      if (!widgetSources.has(databaseId)) deny('Dashboard filter source has no widgets');
      const target = databaseId === page.id ? next : await resolveTarget(databaseId);
      if (!target?.schema.properties.some(({ id, type }) => id === rule.condition.propertyId && type === rule.propertyType))
        deny('Dashboard filter property is unavailable', 403);
    }
  }
  const previousTabs = new Map(previous.rowLayoutTabs?.tabs.map((tab) => [tab.id, tab]));
  for (const tab of next.rowLayoutTabs?.tabs ?? []) {
    const existing = previousTabs.get(tab.id);
    if (existing?.sourceId === tab.sourceId && existing.viewId === tab.viewId &&
        existing.relationPropertyId === tab.relationPropertyId) continue;
    const target = (tab.sourceId === page.id ? next : await resolveTarget(tab.sourceId)) ??
      deny('Row layout tab source is not accessible', 403);
    if (!target.views.some(({ id, type }) => id === tab.viewId && canUseDashboardView(type)))
      deny('Row layout tab source view not found');
    if (tab.relationPropertyId && !databaseRowLayoutTabRelation(target, page.id, tab.relationPropertyId))
      deny('Row layout tab relation must point to the host database');
  }
  const resolve = (property: DbProperty) => resolveTarget(property.relation!.databaseId);
  const copiedSchema = !!plannedDatabases && !previous.schema.properties.length;
  const people = new Set<string>(), assets = new Set<string>();
  for (const prop of next.schema.properties) {
    const old = previous.schema.properties.find((entry) => entry.id === prop.id);
    if (prop.relation && !restoredRelations?.has(prop.id)) {
      const changed = old?.relation?.databaseId !== prop.relation.databaseId;
      const previousDisplay = changed ? [] : old?.relation?.displayPropertyIds ?? [];
      // Copy plans carry settings already stored on the source. Missing target fields are projected away on read.
      const newDisplay = copiedSchema ? []
        : prop.relation.displayPropertyIds?.filter((id) => !previousDisplay.includes(id)) ?? [];
      const previousOrder = changed ? [] : old?.relation?.displayPropertyOrder ?? [];
      const order = prop.relation.displayPropertyOrder ?? [];
      const orderChanged = !copiedSchema && !equal(order, previousOrder);
      if (orderChanged) {
        const target = prop.relation.databaseId === page.id ? next :
          (await resolve(prop)) ?? deny('Related database is not accessible', 403);
        const eligible = new Set(target.schema.properties.filter((field) =>
          field.type === 'title' || databaseRelationDisplayPropertyAllowed(field),
        ).map(({ id }) => id));
        if (order.some((id) => !previousOrder.includes(id) && !eligible.has(id)))
          deny('Invalid relation display order property');
      }
      const changedCells = cells.filter(
        ({ current, previous }) => changed || !equal(previous?.[prop.id], current[prop.id]),
      );
      if (changed || newDisplay.length || changedCells.some(({ current }) => (current[prop.id] as string[] | undefined)?.length)) {
        const target = (await resolve(prop)) ?? deny('Related database is not accessible', 403);
        if (newDisplay.length) {
          const displayable = new Set(target.schema.properties.filter(databaseRelationDisplayPropertyAllowed).map(({ id }) => id));
          if (newDisplay.some((id) => !displayable.has(id))) deny('Invalid relation display property');
        }
        const ids = new Set(target.rows.map((row) => row.id));
        for (const { current, previous } of changedCells) {
          const retained = changed ? undefined : new Set((previous?.[prop.id] as string[] | undefined) ?? []);
          for (const reference of (current[prop.id] as string[]) ?? [])
            if (!retained?.has(reference) && !ids.has(reference)) deny('Related row not found');
        }
      }
    }
    const oldRelationTarget = old?.rollup
      ? previous.schema.properties.find((entry) => entry.id === old.rollup!.relationPropertyId)
          ?.relation?.databaseId
      : undefined;
    const newRelationTarget = prop.rollup
      ? next.schema.properties.find((entry) => entry.id === prop.rollup!.relationPropertyId)
          ?.relation?.databaseId
      : undefined;
    const rollup = prop.rollup;
    if (rollup && (!equal(old?.rollup, rollup) || oldRelationTarget !== newRelationTarget)) {
      const relation = next.schema.properties.find((entry) => entry.id === rollup.relationPropertyId)!;
      const target = await resolve(relation) ?? deny('Related database is not accessible', 403);
      const properties = target.schema.properties;
      if (!properties.some(({ id }) => id === rollup.propertyId)) deny('Rollup property not found');
      if (rollup.aggregation === 'date_range' && !databaseCalendarDateProperties(properties).some(({ id }) => id === rollup.propertyId))
        deny('Date range rollup requires a date property');
    }
    if (prop.type === 'person' || prop.type === 'file')
      for (const { current, previous } of cells) {
        if (equal(previous?.[prop.id], current[prop.id])) continue;
        for (const value of (current[prop.id] as string[]) ?? []) {
          if (prop.type === 'person') people.add(value);
          else if (value.startsWith('/uploads/')) assets.add(value.slice('/uploads/'.length));
        }
      }
  }
  if (people.size) {
    const { sql, values } = unavailableDatabasePeople(page, people);
    if (await db.prepare(`${sql} LIMIT 1`).bind(...values).first()) deny('Person is not available in this workspace');
  }
  if (assets.size && await db.prepare(`SELECT 1 AS invalid FROM uploaded_assets
    WHERE asset_key IN (SELECT value FROM json_each(?)) AND workspace_id IS NOT NULL AND workspace_id IS NOT ? LIMIT 1`)
    .bind(JSON.stringify([...assets]), page.workspaceId ?? null).first())
    deny('File belongs to another workspace', 403);
  const formAssetKeys = ({ views }: DbData) => views.flatMap(({ form }) =>
    (['icon', 'cover'] as const).flatMap((kind) => formImageAsset(form, kind) ?? []));
  const previousFormAssets = new Set(formAssetKeys(previous));
  const newFormAssets = [...new Set(formAssetKeys(next).filter((key) => !previousFormAssets.has(key)))];
  if (newFormAssets.length && await db.prepare(`SELECT 1 FROM json_each(?) requested WHERE NOT EXISTS(
    SELECT 1 FROM uploaded_assets asset WHERE asset.asset_key=requested.value AND asset.workspace_id=? AND asset.created_by=?) LIMIT 1`)
    .bind(JSON.stringify(newFormAssets), page.workspaceId ?? null, actorId).first())
    deny('Upload form images in this workspace before adding them', 403);
  const childIds = new Set<string>();
  for (const row of rows)
    if (row.pageId) {
      const old = oldRows.get(row.id);
      if (old?.pageId !== row.pageId) deny('Row page references are assigned by the server');
      childIds.add(row.pageId);
    }
  if (childIds.size && await db.prepare(`SELECT 1 AS invalid FROM pages_meta
    WHERE id IN (SELECT value FROM json_each(?)) AND (parent_id IS NOT ? OR workspace_id IS NOT ? OR type<>'doc') LIMIT 1`)
    .bind(JSON.stringify([...childIds]), page.id, page.workspaceId ?? null).first())
    deny('Invalid row page reference');
}
const gate = 'EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content=?)';
const editorCommitGate = "EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)";
interface Child {
  pageId: string;
  row: DbRow;
  content: string;
  title?: string;
  sourcePageId?: string;
}
interface RepeatCreation {
  repeat: StoredTemplateRepeat;
  nextRunAt: number;
  processedAt: number;
}

interface LinkedViewCommit {
  id: string;
  oldViewJson: string;
  viewJson: string;
  destination: Page;
  destinationContent: string;
  actorId: string;
}

interface DatabaseCommitOptions {
  reciprocalSchemaWrite?: boolean;
  restoredProperty?: { propertyId: string; deletionId: string; actorId: string; trashRelationCells?: DatabasePropertyTrashRelationCell[] };
  propertyArchives?: DatabasePropertyArchivePlans;
  restorePeer?: { page: Page; raw: string; deletionId: string };
  linkedViewWrite?: LinkedViewCommit;
  bulkActorId?: string;
  bulkDeleteReceipt?: string;
  pasteReceipt?: { id: string; actorId: string; hash: string };
  rowHistory?: DatabaseRowHistoryWrite;
  editorId?: string;
  materializingActorId?: string;
  materializingWithoutLinkAccess?: boolean;
  formOwnerActor?: string;
  formCopy?: { sourceViewId: string; targetViewId: string; actorId: string };
  formResponse?: DatabaseFormAdmission;
  formEmail?: FormEmailCopy;
  formPeople?: { actorId: string; ids: string[] };
  formPropertyHistory?: DbFormPropertySnapshot[];
  formRelations?: FormRelationSelection;
  formUpload?: FormUploadCommit;
  formSubmission?: DatabaseFormSubmissionGrant;
  formSubmissionEdit?: DatabaseFormSubmissionEdit;
  trackRowEdits?: boolean;
  buttonEditedPages?: string[];
  buttonPageIcon?: ButtonPageIconWrite;
}

interface ButtonPageIconWrite {
  rowId: string;
  pageId: string;
  value: string;
  previous?: { createdAt: number; icon: string | null };
}

function buttonEditedPagesAvailable(page: Page, ids: string[], actor: string) {
  return {
    sql: `NOT EXISTS(SELECT 1 FROM json_each(?) entry
      LEFT JOIN pages_meta child ON child.id=entry.value
      LEFT JOIN page_archives archive ON archive.page_id=child.id AND archive.page_created_at=child.created_at
      WHERE child.id IS NULL OR child.parent_id IS NOT ? OR child.workspace_id IS NOT ?
        OR child.type<>'doc' OR NULLIF(child.wrapped_key,'') IS NOT NULL OR archive.page_id IS NOT NULL
        OR COALESCE((${pagePermissionRankQuery(false, 'child.id')}),0)<?)`,
    values: [JSON.stringify(ids), page.id, page.workspaceId ?? null, actor, actor, actor, actor, permissionRank('edit')],
  };
}

function rowCopySourcesAvailable(page: Page, sourceIds: string[], actorId: string) {
  return {
    sql: `NOT EXISTS(SELECT 1 FROM json_each(?) AS copied
      LEFT JOIN pages_meta original ON original.id=copied.value
      WHERE original.id IS NULL OR original.parent_id IS NOT ? OR original.workspace_id IS NOT ?
        OR original.type<>'doc' OR NULLIF(original.wrapped_key,'') IS NOT NULL
        OR COALESCE(original.scope,'') NOT IN ('personal','team')
        OR COALESCE((${pagePermissionRankQuery(true, 'original.id')}),0)<1)`,
    values: [JSON.stringify(sourceIds), page.id, page.workspaceId ?? null, actorId, actorId, actorId, actorId],
  };
}

interface FormRelationPublication {
  slug: string;
  updatedAt: number;
}

interface FormRelationSelection {
  actorId: string | null;
  targets: Array<{
    id: string;
    createdAt: number;
    updatedAt: number;
    token: string | null;
    pageIds: string[];
    publication?: FormRelationPublication;
  }>;
}

function formRelationPreconditions(page: Page, selection?: FormRelationSelection) {
  if (!selection?.targets.length) return { sql: '', values: [] };
  return {
    sql: `AND NOT EXISTS(SELECT 1 FROM json_each(?) selection CROSS JOIN (SELECT ? AS actor) request
      LEFT JOIN pages_meta target ON target.id=(selection.value ->> 'id')
      LEFT JOIN page_content content ON content.page_id=target.id AND content.type='database'
      WHERE target.id IS NULL OR content.page_id IS NULL OR target.workspace_id IS NOT ?
        OR target.created_at IS NOT (selection.value ->> 'createdAt')
        OR content.updated_at IS NOT (selection.value ->> 'updatedAt')
        OR (content.content ->> '_commit') IS NOT (selection.value ->> 'token')
        OR target.type<>'database' OR NULLIF(target.wrapped_key,'') IS NOT NULL OR COALESCE(target.scope,'') NOT IN ('personal','team')
        OR ${pageArchiveExistsSql('target.id')}
        OR COALESCE(CASE WHEN request.actor IS NOT NULL THEN (${pagePermissionRankQuery(true, 'target.id', 'request.actor')})
          WHEN (selection.value ->> 'publication') IS NOT NULL THEN EXISTS(
            SELECT 1 FROM published_pages publication WHERE publication.page_id=target.id
              AND publication.slug=(selection.value ->> '$.publication.slug')
              AND publication.updated_at=(selection.value ->> '$.publication.updatedAt'))
          ELSE (${linkPermissionRankQuery('target.id')}) END,0)<1
        OR EXISTS(SELECT 1 FROM json_each(selection.value -> 'pageIds') selected
          LEFT JOIN pages_meta child ON child.id=selected.value
          WHERE child.id IS NULL OR child.parent_id IS NOT target.id OR child.workspace_id IS NOT target.workspace_id
            OR child.type<>'doc' OR NULLIF(child.wrapped_key,'') IS NOT NULL OR COALESCE(child.scope,'') NOT IN ('personal','team')
            OR ${pageArchiveExistsSql('child.id')}))`,
    values: [JSON.stringify(selection.targets), selection.actorId, page.workspaceId ?? null],
  };
}

function linkedViewPreconditions(page: Page, linked?: LinkedViewCommit) {
  if (!linked) return { sql: '', values: [] };
  const { actorId, destination, destinationContent, id, oldViewJson } = linked;
  const editor = permissionRank('edit');
  const access = (pageId: string) => [pageId, actorId, actorId, actorId, actorId, editor];
  return {
    sql: `AND EXISTS(SELECT 1 FROM linked_database_views WHERE id=? AND source_id=? AND page_id=? AND view_json=?)
      AND EXISTS(SELECT 1 FROM pages_meta AS source JOIN pages_meta AS destination
        ON source.workspace_id IS destination.workspace_id
        WHERE source.id=? AND source.created_at=? AND source.type='database' AND NULLIF(source.wrapped_key,'') IS NULL
        AND destination.id=? AND destination.created_at=? AND destination.type=? AND NULLIF(destination.wrapped_key,'') IS NULL)
      AND EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND type=? AND content=?)
      AND (${pagePermissionRankQuery(false)})>=?
      AND (${pagePermissionRankQuery(false)})>=?`,
    values: [id, page.id, destination.id, oldViewJson,
      page.id, page.createdAt, destination.id, destination.createdAt, destination.type, destination.id, destination.type, destinationContent,
      ...access(page.id), ...access(destination.id)],
  };
}

function newPersonAssignments(before: DbData, after: DbData) {
  const properties = after.schema.properties.filter(({ type, personNotifications }) =>
    type === 'person' && personNotifications !== 'none');
  if (!properties.length) return [];
  const oldRows = new Map(before.rows.map((row) => [row.id, row]));
  const result: { rowId: string; propertyId: string; recipientId: string }[] = [];
  for (const row of after.rows) {
    const old = oldRows.get(row.id);
    for (const { id: propertyId } of properties) {
      const assigned = row.cells[propertyId];
      if (!Array.isArray(assigned) || !assigned.length) continue;
      const oldValue = old?.cells[propertyId];
      const previous = new Set(Array.isArray(oldValue) ? oldValue : []);
      for (const recipientId of assigned) {
        if (typeof recipientId === 'string' && !previous.has(recipientId))
          result.push({ rowId: row.id, propertyId, recipientId });
      }
    }
  }
  return result;
}

function rowContentsChanged(before: DbRow, after: DbRow, properties?: ReadonlySet<string>) {
  if (before.pageFullWidth !== after.pageFullWidth || before.parentRowId !== after.parentRowId ||
      !equal(before.dependsOn, after.dependsOn)) return true;
  const keys = new Set([...Object.keys(before.cells), ...Object.keys(after.cells)]);
  for (const key of keys)
    if ((!properties || properties.has(key)) && !equal(before.cells[key], after.cells[key])) return true;
  return false;
}

function databaseContentsChanged(before: DbData, after: DbData) {
  const { revision: _previousRevision, rows: previousRows, ...previous } = before;
  const { revision: _currentRevision, rows, ...current } = after;
  return !equal(previous, current) || previousRows.length !== rows.length || rows.some((row, index) => {
    const previousRow = previousRows[index]!;
    return row.id !== previousRow.id || rowContentsChanged(previousRow, row);
  });
}

function databaseRowEditorStatements(
  db: D1Database, page: Page, token: string, children: Child[], removedRows: DbRow[], edits: DbRow[],
  editorId: string | undefined, now: number,
) {
  const statements: D1PreparedStatement[] = [];
  const condition = [page.id, token];
  const newlyMaterialized = children.map(({ row, pageId }) => ({ rowId: row.id, pageId }));
  // Hydration and synthetic pages created for Trash inherit a verified prior edit.
  // The person opening or deleting the row is not its editor.
  if (newlyMaterialized.length) statements.push(db.prepare(`
    INSERT INTO page_last_editors(page_id,user_id,edited_at)
    SELECT row_map.value ->> '$.pageId', prior.user_id, prior.edited_at
    FROM json_each(?) row_map JOIN database_row_last_editors prior ON
      prior.database_id=? AND prior.row_id=row_map.value ->> '$.rowId'
    WHERE ${editorCommitGate}
    ON CONFLICT(page_id) DO NOTHING
  `).bind(JSON.stringify(newlyMaterialized), page.id, ...condition));

  const editedPages = edits.flatMap(({ pageId }) => pageId ? [pageId] : []);
  const lazyRows = edits.filter(({ pageId }) => !pageId).map(({ id }) => id);
  const clearedRowIds = [...new Set([
    ...newlyMaterialized.map(({ rowId }) => rowId), ...removedRows.map(({ id }) => id), ...(!editorId ? lazyRows : []),
  ])];
  if (clearedRowIds.length) statements.push(db.prepare(`
    DELETE FROM database_row_last_editors WHERE database_id=? AND row_id IN(SELECT value FROM json_each(?))
      AND ${editorCommitGate}
  `).bind(page.id, JSON.stringify(clearedRowIds), ...condition));

  if (!editorId) {
    if (editedPages.length) statements.push(db.prepare(`
      DELETE FROM page_last_editors WHERE page_id IN (
        SELECT child.id FROM pages_meta child WHERE child.parent_id=? AND child.workspace_id IS ?
          AND child.type='doc' AND child.id IN(SELECT value FROM json_each(?))
      ) AND ${editorCommitGate}
    `).bind(page.id, page.workspaceId ?? null, JSON.stringify(editedPages), ...condition));
    return statements;
  }
  if (editedPages.length) statements.push(db.prepare(`
    INSERT INTO page_last_editors(page_id,user_id,edited_at)
    SELECT child.id,actor.id,? FROM pages_meta child JOIN users actor ON actor.id=?
    WHERE child.parent_id=? AND child.workspace_id IS ? AND child.type='doc' AND child.wrapped_key IS NULL
      AND child.id IN(SELECT value FROM json_each(?)) AND ${editorCommitGate}
    ON CONFLICT(page_id) DO UPDATE SET user_id=excluded.user_id,
      edited_at=MAX(page_last_editors.edited_at,excluded.edited_at)
  `).bind(now, editorId, page.id, page.workspaceId ?? null, JSON.stringify(editedPages), ...condition));

  if (lazyRows.length) statements.push(db.prepare(`
    INSERT INTO database_row_last_editors(database_id,row_id,user_id,edited_at)
    SELECT ?,row_id.value,actor.id,? FROM json_each(?) row_id JOIN users actor ON actor.id=?
    WHERE ${editorCommitGate}
    ON CONFLICT(database_id,row_id) DO UPDATE SET user_id=excluded.user_id,
      edited_at=MAX(database_row_last_editors.edited_at,excluded.edited_at)
  `).bind(page.id, now, JSON.stringify(lazyRows), editorId, ...condition));
  return statements;
}

/** Every side effect is gated on this exact CAS commit, including trash snapshots. */
async function prepareDatabaseCommit(
  db: D1Database,
  page: Page,
  old: Awaited<ReturnType<typeof stored>>,
  next: DbData,
  children: Child[] = [],
  recordEdit = true,
  repeatCreation?: RepeatCreation,
  activityActor?: ReturnType<typeof workspaceActivityActor>,
  { reciprocalSchemaWrite, restoredProperty, propertyArchives, restorePeer, linkedViewWrite, bulkActorId, bulkDeleteReceipt, pasteReceipt, rowHistory,
    editorId, materializingActorId, materializingWithoutLinkAccess, formOwnerActor, formCopy, formResponse, formEmail,
    formSubmission, formSubmissionEdit, trackRowEdits,
    buttonEditedPages, buttonPageIcon, formUpload, formPeople, formRelations, formPropertyHistory }: DatabaseCommitOptions = {},
): Promise<{ statements: D1PreparedStatement[]; token: string }> {
  if (!reciprocalSchemaWrite && !reciprocalRelationSchemaUnchanged(old.data, next))
    return deny('Change the two-way relation through its relation settings', 409);
  if (next !== old.data && !restoredProperty && !databaseRelationLimitsAllowChanges(old.data, next))
    deny('A relation is limited to one page');
  const edited = recordEdit && databaseContentsChanged(old.data, next);
  const now = repeatCreation?.processedAt ?? Date.now(),
    token = crypto.randomUUID(),
    serialized = JSON.stringify({ ...next, _commit: token });
  if (new TextEncoder().encode(serialized).byteLength > 4 * 1024 * 1024)
    deny('Database is too large');
  const condition = [page.id, serialized];
  const nextIds = new Set(next.rows.map((row) => row.id));
  const removedRows = old.data.rows.filter((row) => !nextIds.has(row.id));
  const trashedRows = rowHistory?.type === 'transition' && rowHistory.direction === 'undo' ? [] : removedRows;
  for (const row of trashedRows)
    if (!row.pageId) {
      row.pageId = newId();
      children.push({ pageId: row.pageId, row, content: '', title: rowTitle(old.data, row) });
    }
  const templateIds = new Set(next.templates?.map(({ id }) => id));
  const removedTemplates = old.data.templates?.filter(({ id }) => !templateIds.has(id)) ?? [];
  const previousPropertyIds = new Set(old.data.schema.properties.map(({ id }) => id));
  const addedProperties = next.schema.properties.filter(({ id }) => !previousPropertyIds.has(id)).map(({ id }) => id);
  if (await hasReservedDatabaseProperties(db, page, addedProperties, restoredProperty?.deletionId))
    deny('Restore or permanently delete the archived property before reusing its identifier', 409);
  const archives = newlyArchivedProperties(old.data, next, propertyArchives);
  const archiveAvailableBytes = MAX_DELETED_DATABASE_PROPERTY_BYTES -
    archives.reduce((sum, { content }) => sum + new TextEncoder().encode(content).byteLength, 0);
  if (archives.length && (archiveAvailableBytes < 0 ||
      (await deletedDatabasePropertyBytes(db, page) ?? 0) > archiveAvailableBytes))
    deny('Deleted property storage is full. Permanently delete an archived property first.', 409);
  const archivePrecondition = propertyArchivePreconditions(page, addedProperties, archiveAvailableBytes, restoredProperty);
  const restorePeerPrecondition = restorePeer ? `AND EXISTS(SELECT 1 FROM pages_meta peer JOIN page_content content ON content.page_id=peer.id
    JOIN database_deleted_properties deleted ON deleted.page_id=peer.id AND deleted.page_created_at=peer.created_at
    WHERE peer.id=? AND peer.created_at=? AND content.content=? AND deleted.deletion_id=?)` : '';
  const restorePeerValues = restorePeer ? [restorePeer.page.id, restorePeer.page.createdAt, restorePeer.raw, restorePeer.deletionId] : [];
  const destructive =
    removedRows.length > 0 ||
    old.data.schema.properties.some(
      (prop) => next.schema.properties.find((entry) => entry.id === prop.id)?.type !== prop.type,
    ) ||
    removedTemplates.length > 0 ||
    old.data.views.some((view) => !next.views.some((entry) => entry.id === view.id));
  const oldRows = new Map(old.data.rows.map((row) => [row.id, row]));
  const previousTypes = new Map(old.data.schema.properties.map(({ id, type }) => [id, type]));
  const comparableProperties = trackRowEdits && new Set(next.schema.properties
    .filter(({ id, type }) => previousTypes.get(id) === type).map(({ id }) => id));
  const rowEdits = (edited || buttonPageIcon) && comparableProperties ? next.rows.filter((row) => {
    if (buttonPageIcon?.rowId === row.id) return true;
    const previous = oldRows.get(row.id);
    return edited && (!previous || rowContentsChanged(previous, row, comparableProperties));
  }) : [];
  const newChildIds = new Set(children.map(({ pageId }) => pageId));
  const titleChanges = next.rows.flatMap((row) => {
    if (!row.pageId || newChildIds.has(row.pageId)) return [];
    const previous = rowTitle(old.data, oldRows.get(row.id) ?? row), title = rowTitle(next, row);
    return previous === title ? [] : [[row.pageId, { previous, title }] as const];
  });
  const titleChangesJson = titleChanges.length ? JSON.stringify(Object.fromEntries(titleChanges)) : undefined;
  const childPreconditions = titleChangesJson ? `AND NOT EXISTS(SELECT 1 FROM json_each(?) AS change
    JOIN pages_meta child ON child.id=change.key WHERE child.parent_id=? AND child.title<>change.value ->> '$.previous')` : '';
  const childValues = titleChangesJson ? [titleChangesJson, page.id] : [];
  const copiedChildren = children.flatMap(({ sourcePageId }) => sourcePageId ? [sourcePageId] : []);
  const copyPreconditions = copiedChildren.length ? rowCopySourcesAvailable(page, copiedChildren, bulkActorId!) : undefined;
  if (copyPreconditions && !(await db.prepare(`SELECT 1 WHERE ${copyPreconditions.sql}`).bind(...copyPreconditions.values).first()))
    deny('A source row page is no longer available', 409);
  const permissionActor = formResponse || formSubmissionEdit ? undefined : formOwnerActor ?? bulkActorId ?? editorId ?? materializingActorId;
  const buttonPreconditions = buttonEditedPages?.length
    ? buttonEditedPagesAvailable(page, buttonEditedPages, permissionActor!) : undefined;
  const previousIcon = buttonPageIcon?.previous;
  const iconPrecondition = buttonPageIcon && previousIcon
    ? "AND EXISTS(SELECT 1 FROM pages_meta icon_page WHERE icon_page.id=? AND icon_page.created_at=? AND icon_page.icon IS ?)"
    : '';
  const iconValues = buttonPageIcon && previousIcon ? [buttonPageIcon.pageId, previousIcon.createdAt, previousIcon.icon] : [];
  const databasePlacement = `AND EXISTS(SELECT 1 FROM pages_meta live
    WHERE live.id=? AND live.created_at=? AND live.workspace_id IS ? AND live.parent_id IS ?
      AND live.scope IS ? AND live.owner_id IS ? AND live.team_id IS ?
      AND live.type='database' AND NULLIF(live.wrapped_key,'') IS NULL)`;
  const databasePlacementValues = [page.id, page.createdAt, page.workspaceId, page.parentId,
    page.scope, page.ownerId, page.teamId];
  const currentPermission = permissionActor
    ? `AND (${pagePermissionRankQuery(!materializingWithoutLinkAccess && !formOwnerActor)})>=?`
    : '';
  const currentPermissionValues = permissionActor ? [page.id, permissionActor, permissionActor, permissionActor,
    permissionActor, permissionRank(formOwnerActor ? 'full' : materializingActorId ? 'view' : 'edit')] : [];
  const formPreconditions = formResponsePreconditions(page, formResponse);
  const uploadPreconditions = formUploadPreconditions(page, formUpload, now);
  const peoplePreconditions = formPeoplePreconditions(page, formPeople);
  const relationPreconditions = formRelationPreconditions(page, formRelations);
  const submissionPreconditions = formSubmissionEditPreconditions(page, formSubmissionEdit);
  const repeat = repeatCreation?.repeat;
  const repeatPreconditions = repeat
    ? `AND EXISTS(SELECT 1 FROM database_template_repeats WHERE ${templateRepeatSlot})
       AND ${templateRepeatSourceGate}`
    : '';
  const repeatValues = repeat
    ? [...templateRepeatSlotValues(repeat), ...templateRepeatSourceValues(page, repeat.actor_id)]
    : [];
  const linkedPrecondition = linkedViewPreconditions(page, linkedViewWrite);
  const pastePrecondition = pasteReceipt ? `AND NOT EXISTS(SELECT 1 FROM database_paste_receipts
    WHERE page_id=? AND page_created_at=? AND request_id=?)` : '';
  const pasteKey = pasteReceipt ? [page.id, page.createdAt, pasteReceipt.id] : [];
  const historyPrecondition = databaseRowHistoryPrecondition(page, rowHistory);
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE page_content SET content=?,updated_at=? WHERE page_id=? AND type='database' AND content=?
        ${childPreconditions} ${repeatPreconditions} ${archivePrecondition.sql} ${restorePeerPrecondition} ${linkedPrecondition.sql} ${databasePlacement}
        ${currentPermission} ${formPreconditions.sql} ${uploadPreconditions.sql} ${peoplePreconditions.sql}
        ${relationPreconditions.sql} ${submissionPreconditions.sql} ${pastePrecondition}
        ${historyPrecondition.sql} ${copyPreconditions ? `AND ${copyPreconditions.sql}` : ''}
        ${buttonPreconditions ? `AND ${buttonPreconditions.sql}` : ''} ${iconPrecondition}`,
      )
      .bind(
        serialized, edited ? now : old.content.updatedAt, page.id, old.raw,
        ...childValues, ...repeatValues, ...archivePrecondition.values, ...restorePeerValues, ...linkedPrecondition.values,
        ...databasePlacementValues, ...currentPermissionValues, ...formPreconditions.values, ...uploadPreconditions.values,
        ...peoplePreconditions.values, ...relationPreconditions.values, ...submissionPreconditions.values,
        ...pasteKey, ...historyPrecondition.values,
        ...(copyPreconditions?.values ?? []), ...(buttonPreconditions?.values ?? []), ...iconValues,
      ),
  ];
  if (pasteReceipt) statements.push(db.prepare(
    `INSERT INTO database_paste_receipts(page_id,page_created_at,request_id,actor_id,request_hash)
      SELECT ?,?,?,?,? WHERE ${gate}`,
  ).bind(...pasteKey, pasteReceipt.actorId, pasteReceipt.hash, ...condition));
  if (rowHistory) statements.push(...databaseRowHistoryStatements(db, page, serialized, rowHistory));
  if (formCopy) statements.push(recordDatabaseFormCopySharing(db, page,
    formCopy.sourceViewId, formCopy.targetViewId, formCopy.actorId, token));
  if (linkedViewWrite) {
    statements.push(db.prepare(
      `UPDATE linked_database_views SET view_json=?
        WHERE id=? AND source_id=? AND page_id=? AND view_json=? AND ${gate}`,
    ).bind(linkedViewWrite.viewJson, linkedViewWrite.id, page.id, linkedViewWrite.destination.id,
      linkedViewWrite.oldViewJson, ...condition));
    // A successful source CAS must never leave the linked order uncommitted.
    statements.push(db.prepare(
      `SELECT CASE WHEN NOT (${gate}) OR changes()=1 THEN 1 ELSE json('linked_view_conflict') END`,
    ).bind(...condition));
  }
  if (edited && activityActor) {
    statements.push(recordWorkspaceActivity(db, {
      ...activityActor, pageId: page.id, kind: 'databaseEdited', createdAt: now, requireChange: true,
    }));
    const assignments = restoredProperty ? [] : newPersonAssignments(old.data, next);
    for (let index = 0; index < assignments.length; index += 500) {
      statements.push(recordPersonAssignments(db, {
        pageId: page.id,
        commitToken: token,
        ...activityActor,
        createdAt: now,
        assignments: assignments.slice(index, index + 500),
      }));
    }
  }
  if (edited) {
    statements.push(
      db
        .prepare(`UPDATE pages_meta SET updated_at=? WHERE id=? AND ${gate}`)
        .bind(now, page.id, ...condition),
    );
    if (formResponse?.kind !== 'public') statements.push(editorId ? recordPageEditor(db, page.id, editorId, now, true) : db.prepare(
      `DELETE FROM page_last_editors WHERE page_id=? AND ${editorCommitGate}`,
    ).bind(page.id, page.id, token));
    statements.push(
      db
        .prepare(
          `INSERT INTO page_history(page_id,filename,content,created_at) SELECT ?,?,?,? WHERE ${gate} AND (? OR NOT EXISTS(SELECT 1 FROM page_history WHERE page_id=? AND created_at>?))`,
        )
        .bind(
          page.id,
          `${now}-${token}.json`,
          old.raw,
          now,
          ...condition,
          destructive ? 1 : 0,
          page.id,
          now - 30000,
        ),
    );
    statements.push(
      db
        .prepare(
          `DELETE FROM page_history WHERE page_id=? AND ${gate} AND filename NOT IN(SELECT filename FROM page_history WHERE page_id=? ORDER BY created_at DESC,filename DESC LIMIT 20)`,
        )
        .bind(page.id, ...condition, page.id),
    );
  }
  if (formResponse?.kind === 'public') statements.push(recordPublicFormResponse(db, formResponse, page, token));
  if (formResponse && formEmail) statements.push(recordFormEmailCopies(db, page, formResponse.viewId, token, now, formEmail));
  if (linkedViewWrite && editorId) statements.push(db.prepare(
    `UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=? AND ${editorCommitGate}`,
  ).bind(now, linkedViewWrite.destination.id, page.id, token),
    recordPageEditor(db, linkedViewWrite.destination.id, editorId, now, true));
  if (children.length) {
    const nextIndex = new Map(next.rows.map((row, index) => [row.id, index]));
    const metadata = JSON.stringify(children.map((child) => ({
      id: child.pageId, title: child.title ?? rowTitle(next, child.row),
      order: nextIndex.get(child.row.id) ?? 0, created: Date.parse(child.row.createdAt) || now,
      updated: Date.parse(child.row.updatedAt) || now, source: child.sourcePageId,
    })));
    statements.push(
      db
        .prepare(
          `INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,workspace_id,sort_order,wrapped_key,created_at,updated_at)
      SELECT value ->> '$.id',value ->> '$.title',?,'doc','','',?,?,?,?,value ->> '$.order',NULL,
        value ->> '$.created',value ->> '$.updated' FROM json_each(?) WHERE ${gate}`,
        )
        .bind(page.id, page.scope, page.ownerId, page.teamId, page.workspaceId ?? null, metadata, ...condition),
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO page_content(page_id,type,content,updated_at)
          SELECT item.value ->> '$.id','doc',COALESCE(original.content,''),item.value ->> '$.updated'
          FROM json_each(?) item LEFT JOIN page_content original
            ON original.page_id=item.value ->> '$.source' AND original.type='doc' WHERE ${gate}`,
        )
        .bind(metadata, ...condition),
    );
    for (const child of children)
      if (child.content) statements.push(db.prepare(
        `UPDATE page_content SET content=? WHERE page_id=? AND type='doc' AND ${gate}`,
      ).bind(child.content, child.pageId, ...condition));
    statements.push(
      db
        .prepare(
          `INSERT INTO page_access_settings(page_id,general_access,permission)
          SELECT value ->> '$.id','restricted','view' FROM json_each(?) WHERE ${gate}`,
        )
        .bind(metadata, ...condition),
    );
  }
  if (formSubmission) statements.push(...recordFormSubmission(db, page, formSubmission, token, now));
  if (formUpload) statements.push(...commitFormUploads(db, page, formUpload, token));
  statements.push(...formPropertyHistoryStatements(db, page, token,
    addedProperties.filter((id) => id !== restoredProperty?.propertyId), formPropertyHistory ?? []));
  if (titleChangesJson) {
    statements.push(
      db
        .prepare(
          `UPDATE pages_meta SET title=change.value ->> '$.title',updated_at=? FROM json_each(?) AS change
          WHERE pages_meta.id=change.key AND parent_id=? AND ${gate}`,
        )
        .bind(now, titleChangesJson, page.id, ...condition),
    );
  }
  if (buttonPageIcon) statements.push(db.prepare(
    `UPDATE pages_meta SET icon=?,updated_at=MAX(updated_at,?) WHERE id=? AND parent_id=? AND ${gate}`,
  ).bind(buttonPageIcon.value, now, buttonPageIcon.pageId, page.id, ...condition));
  if (editorId || children.length || removedRows.length) statements.push(...databaseRowCreatorStatements(
    db, page, token, editorId ? next.rows.filter(({ id }) => !oldRows.has(id)).map(({ id }) => id) : [],
    children.map(({ row, pageId }) => ({ rowId: row.id, pageId })), removedRows.map(({ id }) => id), editorId,
  ));
  statements.push(...databaseRowEditorStatements(db, page, token, children, removedRows, rowEdits, editorId, now));
  const removed = trashedRows.filter((row) => row.pageId);
  if (removed.length)
    statements.push(
      ...trashChildren(db, page, serialized, removed, old.data.schema.properties, token, now, bulkDeleteReceipt),
    );
  if (removedTemplates.length)
    statements.push(db
      .prepare(
        `DELETE FROM database_template_repeats
         WHERE page_id=? AND template_id IN (SELECT value FROM json_each(?)) AND ${gate}`,
      )
      .bind(page.id, JSON.stringify(removedTemplates.map(({ id }) => id)), ...condition));
  if (repeatCreation)
    statements.push(db
      .prepare(
        `UPDATE database_template_repeats SET next_run_at=?,available_at=?
         WHERE ${templateRepeatSlot} AND ${gate}`,
      )
      .bind(
        repeatCreation.nextRunAt, repeatCreation.nextRunAt,
        ...templateRepeatSlotValues(repeatCreation.repeat), ...condition,
      ));
  statements.push(...propertyArchiveStatements(
    db, page, serialized, old.data, next, trashedRows, removedTemplates.map(({ id }) => id),
    now, restoredProperty, archives,
  ));
  const changedColorProperties = old.data.schema.properties.filter((property) =>
    next.schema.properties.find(({ id }) => id === property.id)?.type !== property.type).map(({ id }) => id);
  if (!old.data.subItemsEnabled && next.subItemsEnabled) {
    statements.push(db.prepare(
      `UPDATE linked_database_views SET view_json=json_set(view_json,'$.subItemsFilter','parents')
        WHERE source_id=? AND ${gate} AND view_json ->> 'type' IN ('table','list','timeline')
        AND json_type(view_json,'$.subItemsFilter') IS NULL`,
    ).bind(page.id, ...condition));
  }
  if (changedColorProperties.length) {
    // A linked view has independent settings. Drop old type-bound color rules
    // in the same transaction as the source schema change.
    const affected = JSON.stringify(changedColorProperties);
    const hasChangedType = "rule.value ->> '$.condition.propertyId' IN (SELECT value FROM json_each(?))";
    statements.push(db.prepare(
      `UPDATE linked_database_views SET view_json=json_set(view_json,'$.conditionalColors',json((
        SELECT json_group_array(json(rule.value)) FROM json_each(view_json,'$.conditionalColors') rule
        WHERE NOT (${hasChangedType})
      ))) WHERE source_id=? AND ${gate}
      AND EXISTS(SELECT 1 FROM json_each(view_json,'$.conditionalColors') rule WHERE ${hasChangedType})`,
    ).bind(affected, page.id, ...condition, affected));
  }
  const beforeUnsortable = new Set(old.data.schema.properties.filter((property) =>
    !databaseSortPropertyAllowed(property)).map(({ id }) => id));
  const afterUnsortable = new Set(next.schema.properties.filter((property) =>
    !databaseSortPropertyAllowed(property)).map(({ id }) => id));
  const changedSortEligibility = [...beforeUnsortable, ...afterUnsortable].filter((id) =>
    beforeUnsortable.has(id) !== afterUnsortable.has(id));
  if (changedSortEligibility.length) {
    const affected = JSON.stringify(changedSortEligibility);
    const invalidSort = "criterion.value ->> '$.propertyId' IN (SELECT value FROM json_each(?))";
    statements.push(db.prepare(
      `UPDATE linked_database_views SET view_json=json_set(view_json,'$.sorts',json((
        SELECT json_group_array(json(criterion.value)) FROM json_each(view_json,'$.sorts') criterion
        WHERE NOT (${invalidSort})
      ))) WHERE source_id=? AND ${gate}
      AND EXISTS(SELECT 1 FROM json_each(view_json,'$.sorts') criterion WHERE ${invalidSort})`,
    ).bind(affected, page.id, ...condition, affected));
  }
  // D1 can count trigger writes in its mutation metadata. Check this commit's own token.
  statements.push(db.prepare(`SELECT EXISTS (
    SELECT 1 FROM page_content WHERE page_id = ? AND content ->> '_commit' = ?
  ) AS committed`).bind(page.id, token));
  return { statements, token };
}

async function commit(...args: Parameters<typeof prepareDatabaseCommit>): Promise<boolean> {
  if (reciprocalRelationCellsChanged(args[2].data, args[3]))
    throw new DatabaseReciprocalRelationConflict('This operation cannot synchronize the two-way relation');
  const { statements } = await prepareDatabaseCommit(...args);
  const db = args[0];
  const results = await db.batch<{ committed: number }>(statements);
  return results.at(-1)?.results[0]?.committed === 1;
}
interface ReciprocalDatabaseWrite {
  page: Page;
  previous: Awaited<ReturnType<typeof stored>>;
  data: DbData;
  propertyArchives?: DatabasePropertyArchivePlans;
}

async function editableReciprocalDatabase(c: Context<AppEnv>, source: Page, targetId: string) {
  const target = targetId === source.id ? source : await getPage(c.env.DB, targetId);
  if (!c.get('sessionId') || !target || target.workspaceId !== source.workspaceId ||
      !relationCreateWorkspaceMatches(c, source) || !await canCreateDatabaseRelation(c.env.DB, target, c.get('userId')))
    return deny('The two-way relation needs edit access to both active databases', 403);
  return target;
}

async function planDatabaseReciprocalWrites(
  c: Context<AppEnv>, seeds: readonly ReciprocalDatabaseWrite[], now = new Date(), allowDisplacement = true,
): Promise<Map<string, ReciprocalDatabaseWrite>> {
  const writes = new Map(seeds.map((write) => [write.page.id, write]));
  const root = seeds[0]?.page;
  if (!root) return writes;
  for (const { previous, data } of seeds)
    if (!reciprocalRelationSchemaUnchanged(previous.data, data))
      return deny('Use two-way relation settings to change a paired property', 409);
  const source = new Map(seeds.map(({ page, previous, data }) =>
    [page.id, { previous: previous.data, data } satisfies ReciprocalRelationDataset]));
  const staged = await planReciprocalRelationEdits(source, async (id) => {
    const page = await editableReciprocalDatabase(c, root, id);
    const previous = await stored(c.env.DB, page);
    writes.set(page.id, { page, previous, data: previous.data });
    return { previous: previous.data, data: previous.data };
  }, c.get('userId'), now, allowDisplacement);
  for (const [id, { data }] of staged) {
    const write = writes.get(id)!;
    if (write.data !== data) await editableReciprocalDatabase(c, root, id);
    writes.set(id, { ...write, data });
  }
  return writes;
}

async function validateDatabaseReciprocalWrites(
  db: D1Database, actorId: string, plans: ReadonlyMap<string, ReciprocalDatabaseWrite>,
) {
  const plannedData = new Map([...plans].map(([id, { data }]) => [id, data]));
  for (const { page, previous, data } of plans.values())
    await validateReferences(db, actorId, page, data, previous.data, data.rows, plannedData);
}

async function commitDatabaseReciprocalWrites(
  c: Context<AppEnv>, plans: ReadonlyMap<string, ReciprocalDatabaseWrite>, sourceId: string,
  options: DatabaseCommitOptions, children: Child[] = [], beforeWrites: readonly D1PreparedStatement[] = [],
): Promise<boolean> {
  const db = c.env.DB;
  const actorId = c.get('userId');
  const activity = workspaceActivityActor(c.get('user'));
  const writes = [];
  for (const { page, previous, data, propertyArchives } of plans.values()) {
    const local = page.id === sourceId;
    const prepared = await prepareDatabaseCommit(db, page, previous, data, local ? children : [],
      data.revision !== previous.data.revision, undefined, activity, {
        ...(local ? options : {
          bulkActorId: actorId, editorId: actorId, trackRowEdits: true,
          reciprocalSchemaWrite: options.reciprocalSchemaWrite,
        }),
        propertyArchives,
      });
    writes.push({ ...prepared, id: page.id });
  }
  const checks = writes.map(({ id, token }) => {
    const { sql, values } = databaseRelationWriteGuard(plans.get(id)!.page, actorId);
    return db.prepare(`SELECT CASE WHEN ${sql} AND EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)
      THEN 1 ELSE json('database_reciprocal_conflict') END`).bind(...values, id, token);
  });
  try {
    await db.batch([...beforeWrites, ...writes.flatMap(({ statements }) => statements), ...checks]);
    return true;
  } catch (error) {
    if (error instanceof Error && /malformed JSON/i.test(error.message)) return false;
    throw error;
  }
}

function trashChildren(
  db: D1Database,
  parent: Page,
  serialized: string,
  rows: DbRow[],
  properties: DbProperty[],
  token: string,
  now: number,
  bulkDeleteReceipt?: string,
): D1PreparedStatement[] {
  const parentId = parent.id;
  const condition = [parentId, serialized],
    roots = rows.map((row) => row.pageId!);
  const rowSnapshots = JSON.stringify(Object.fromEntries(rows.map((row) => [row.pageId!, row])));
  const subtree = `WITH RECURSIVE subtree(id) AS(SELECT id FROM pages_meta WHERE id IN(SELECT value FROM json_each(?)) AND parent_id=? UNION SELECT p.id FROM pages_meta p JOIN subtree s ON p.parent_id=s.id) SELECT id FROM subtree`;
  const selected = `json_extract(page_meta_json,'$._databaseDeletion')=?`;
  const nestedEditors = `CASE WHEN p.type='database' THEN (SELECT json_group_array(json_array(row_id,user_id,edited_at))
    FROM database_row_last_editors WHERE database_id=p.id) END`;
  const metadata = `json_object('id',p.id,'title',p.title,'parentId',p.parent_id,'type',p.type,'icon',p.icon,'cover',p.cover,'scope',p.scope,'ownerId',p.owner_id,'teamId',p.team_id,'workspaceId',p.workspace_id,'order',p.sort_order,'wrappedKey',p.wrapped_key,'createdAt',p.created_at,'updatedAt',p.updated_at,'_lastEditorId',editor.user_id,'_lastEditorAt',editor.edited_at,'_databaseRowEditors',json(${nestedEditors}),'_trashContentUpdatedAt',(SELECT c.updated_at FROM page_content c WHERE c.page_id=p.id),'_databaseDeletion',?,'_databaseId',?,'_databaseCreatedAt',?,'_databaseProperties',json(?),'_databaseRow',json(COALESCE((SELECT value FROM json_each(?) WHERE key=p.id),'null'))${bulkDeleteReceipt ? ",'_databaseBulkDelete',?" : ''})`;
  return [
    db
      .prepare(
        `INSERT INTO trash_meta(trash_id,page_id,page_meta_json,comments_json,reactions_json,favorites_json,history_json,deleted_at)
      SELECT lower(hex(randomblob(11))),p.id,${metadata},
      (SELECT json_group_array(json_object('pageId',page_id,'id',comment_id,'text',text,'authorId',author_id,'authorName',author_name,'createdAt',created_at,'editedAt',edited_at,'parentId',parent_id,'blockId',block_id,'textAnchor',json(text_anchor_json),'propertyId',property_id,'resolved',resolved,'reactions',json('[]'))) FROM comments WHERE page_id=p.id),
      (SELECT json_group_array(json_object('pageId',page_id,'commentId',comment_id,'emoji',emoji,'userId',user_id,'userName',user_name)) FROM comment_reactions WHERE page_id=p.id),
      (SELECT json_group_array(json_object('pageId',page_id,'userId',user_id,'position',position,'createdAt',created_at)) FROM favorites WHERE page_id=p.id),
      (SELECT json_group_array(json_object('filename',filename,'content',content,'createdAt',created_at)) FROM page_history WHERE page_id=p.id),?
      FROM pages_meta p LEFT JOIN page_last_editors editor ON editor.page_id=p.id
      WHERE p.id IN(${subtree}) AND ${gate}`,
      )
      .bind(
        token,
        parentId,
        parent.createdAt,
        JSON.stringify(properties),
        rowSnapshots,
        ...(bulkDeleteReceipt ? [bulkDeleteReceipt] : []),
        now,
        JSON.stringify(roots),
        parentId,
        ...condition,
      ),
    db
      .prepare(
        `INSERT INTO trash_content(trash_id,type,content,deleted_at) SELECT t.trash_id,c.type,c.content,? FROM page_content c JOIN trash_meta t ON t.page_id=c.page_id WHERE ${selected} AND ${gate}`,
      )
      .bind(now, token, ...condition),
    db
      .prepare(
        `INSERT OR IGNORE INTO page_access_settings(page_id,general_access,permission) SELECT page_id,'restricted','view' FROM trash_meta WHERE ${selected} AND ${gate}`,
      )
      .bind(token, ...condition),
    db
      .prepare(
        `DELETE FROM pages_meta WHERE id IN(SELECT page_id FROM trash_meta WHERE ${selected}) AND ${gate}`,
      )
      .bind(token, ...condition),
  ];
}
function errorResponse(c: Context<AppEnv>, error: unknown) {
  if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
  if (error instanceof DatabaseStructureLockedError) return c.json({ error: error.message }, 409);
  if (error instanceof DatabaseConditionalColorConflictError) return c.json({ error: error.message }, 409);
  if (error instanceof DatabaseFormPropertyConflictError) return c.json({ error: error.message }, 409);
  if (error instanceof DatabaseTableRowGroupMoveConflictError || error instanceof DatabaseRelationDisplayConflictError)
    return c.json({ error: error.message }, 409);
  if (error instanceof DatabaseRowHistoryConflictError || error instanceof DatabaseReciprocalRelationConflict)
    return c.json({ error: error.message }, 409);
  if (error instanceof DatabaseValidationError) return c.json({ error: error.message }, 400);
  throw error;
}

type StoredLinkedView = {
  source_id: string;
  previous_source_id?: string | null;
  previous_view_id?: string | null;
  page_id: string;
  view_json: string;
  request_hash: string;
  host_kind: 'document' | 'database';
};
const linkedView = (db: D1Database, id: string) => db.prepare(
  'SELECT source_id,page_id,view_json,request_hash,host_kind,previous_source_id,previous_view_id FROM linked_database_views WHERE id=?',
).bind(id).first<StoredLinkedView>();

async function requestFingerprint(input: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function templateCreationReceipt(action: Extract<DbMutation, { type: 'row.add' }>, actorId: string) {
  const { row, templateId, viewId } = action;
  const cells = Object.fromEntries(Object.entries(row.cells ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  return requestFingerprint(JSON.stringify({
    actorId,
    rowId: row.id,
    cells,
    parentRowId: row.parentRowId,
    dependsOn: row.dependsOn,
    pageFullWidth: row.pageFullWidth ?? undefined,
    templateId,
    viewId,
  }));
}

async function materializeTemplateRow(
  previous: DbData,
  next: DbData,
  action: Extract<DbMutation, { type: 'row.add' }>,
  actorId: string,
): Promise<Child | undefined> {
  const template = resolveDatabaseRowTemplate(previous, action);
  if (!template) return undefined;
  const row = next.rows.find((entry) => entry.id === action.row.id)!;
  row.pageId = newId();
  row.templateRequestHash = await templateCreationReceipt(action, actorId);
  return { pageId: row.pageId, row, content: materializeTemplateContent(template.content) };
}

function ensureRepeatTemplate(data: DbData, templateId: string) {
  if (!data.templates?.some((template) => template.id === templateId))
    deny('Template not found', 404);
}

databaseRouter.get('/:id/templates/:templateId/repeat', async (c) => {
  try {
    const db = c.env.DB;
    const page = await allowed(c, c.req.param('id'), true);
    const { data } = await stored(db, page);
    const templateId = c.req.param('templateId');
    ensureRepeatTemplate(data, templateId);
    const repeat = await getTemplateRepeat(db, page.id, templateId);
    c.header('Cache-Control', 'no-store');
    return c.json({ repeat: projectTemplateRepeat(repeat, page) });
  } catch (error) {
    return errorResponse(c, error);
  }
});

function repeatSettings(body: unknown): DbTemplateRepeatSettings | null {
  if (!body || typeof body !== 'object' || !('settings' in body))
    return deny('Invalid template repeat settings');
  try {
    return body.settings === null ? null : normalizeTemplateRepeatSettings(body.settings);
  } catch (cause) {
    return deny(cause instanceof Error ? cause.message : 'Invalid template repeat settings');
  }
}

databaseRouter.put('/:id/templates/:templateId/repeat', async (c) => {
  try {
    const settings = repeatSettings(await readBody(c));
    const actor = c.get('userId');
    const db = c.env.DB;
    const templateId = c.req.param('templateId');
    const settingsJson = settings && JSON.stringify(settings);
    c.header('Cache-Control', 'no-store');
    for (let attempt = 0; attempt < 4; attempt++) {
      const page = await allowed(c, c.req.param('id'), true);
      const old = await stored(db, page);
      ensureRepeatTemplate(old.data, templateId);
      if (structureLockedFor(old.data, actor)) throw new DatabaseStructureLockedError();
      const guard = [page.id, old.raw, ...templateRepeatSourceValues(page, actor)];
      if (settings) {
        let due: number;
        try {
          due = nextTemplateOccurrence(settings, Date.now());
        } catch (cause) {
          return deny(cause instanceof Error ? cause.message : 'Invalid repeat occurrence');
        }
        const update = db.prepare(
          `INSERT INTO database_template_repeats
             (page_id,template_id,actor_id,workspace_id,settings_json,version,next_run_at,available_at)
           SELECT ?,?,?,?,?,?,?,? WHERE ${gate} AND ${templateRepeatSourceGate}
           ON CONFLICT(page_id,template_id) DO UPDATE SET actor_id=excluded.actor_id,
             workspace_id=excluded.workspace_id,settings_json=excluded.settings_json,
             version=excluded.version,next_run_at=excluded.next_run_at,available_at=excluded.available_at
           WHERE actor_id<>excluded.actor_id OR workspace_id IS NOT excluded.workspace_id
             OR settings_json<>excluded.settings_json`,
        ).bind(
          page.id, templateId, actor, page.workspaceId ?? null, settingsJson,
          crypto.randomUUID(), due, due, ...guard,
        );
        await db.batch([update, recordPageEditor(db, page.id, actor, Date.now(), true)]);
        const saved = await getTemplateRepeat(db, page.id, templateId);
        if (saved && saved.actor_id === actor && saved.settings_json === settingsJson &&
            saved.workspace_id === (page.workspaceId ?? null))
          return c.json({ repeat: projectTemplateRepeat(saved, page) });
      } else {
        const remove = db.prepare(
          `DELETE FROM database_template_repeats WHERE page_id=? AND template_id=?
           AND ${gate} AND ${templateRepeatSourceGate}`,
        ).bind(page.id, templateId, ...guard);
        await db.batch([remove, recordPageEditor(db, page.id, actor, Date.now(), true)]);
        if (!(await getTemplateRepeat(db, page.id, templateId))) return c.json({ repeat: null });
      }
    }
    return deny('The database changed repeatedly. Please retry.', 409);
  } catch (error) {
    return errorResponse(c, error);
  }
});

async function runTemplateRepeat(db: D1Database, repeat: StoredTemplateRepeat, now: number) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const page = await getPage(db, repeat.page_id);
    if (
      page?.type !== 'database' ||
      page.wrappedKey ||
      (page.workspaceId ?? null) !== repeat.workspace_id ||
      permissionRank(await pagePermission(db, repeat.actor_id, page)) < 3
    ) {
      await removeTemplateRepeatSlot(db, repeat);
      return false;
    }
    if (await databasePrimarySourceRetired(db, page)) return false;
    const old = await stored(db, page);
    if (!old.data.templates?.some((template) => template.id === repeat.template_id)) {
      await removeTemplateRepeatSlot(db, repeat);
      return false;
    }
    const settings = normalizeTemplateRepeatSettings(JSON.parse(repeat.settings_json));
    const nextRunAt = nextTemplateOccurrence(settings, now + 1);
    const stamp = new Date(now);
    const rowId = (await requestFingerprint(JSON.stringify(templateRepeatSlotValues(repeat)))).slice(0, 32);
    if (old.data.rows.some((row) => row.id === rowId)) {
      const latest = await getTemplateRepeat(db, page.id, repeat.template_id);
      if (latest?.version !== repeat.version || latest.next_run_at !== repeat.next_run_at) return false;
      throw new DatabaseValidationError('Scheduled row identifier is already in use');
    }
    const action: Extract<DbMutation, { type: 'row.add' }> = {
      type: 'row.add',
      templateId: repeat.template_id,
      row: {
        id: rowId,
        cells: {},
        createdAt: stamp.toISOString(),
        updatedAt: stamp.toISOString(),
      },
    };
    const next = applyDatabaseMutation(old.data, action, repeat.actor_id, stamp);
    const row = next.rows.find((entry) => entry.id === action.row.id)!;
    await validateReferences(db, repeat.actor_id, page, next, old.data, [row]);
    const child = await materializeTemplateRow(old.data, next, action, repeat.actor_id);
    if (!child) return false;
    const actor = await getUserById(db, repeat.actor_id);
    const activity = actor ? workspaceActivityActor(actor) : undefined;
    const occurrence = { repeat, nextRunAt, processedAt: now };
    const committed = reciprocalRelationCellsChanged(old.data, next)
      ? await commitReciprocalTemplateOccurrence(db, page, old, next, child, occurrence, activity)
      : await commit(db, page, old, next, [child], true, occurrence, activity);
    if (committed) return true;
    const latest = await getTemplateRepeat(db, page.id, repeat.template_id);
    if (latest?.version !== repeat.version || latest.next_run_at !== repeat.next_run_at) break;
  }
  return false;
}

/** Processes an indexed due batch from the server clock, independently of requests. */
export async function runDueDatabaseTemplates(env: AppEnv['Bindings'], now = Date.now()) {
  const db = env.DB;
  const { results } = await db.prepare(
    `SELECT repeat.* FROM database_template_repeats repeat JOIN pages_meta page ON page.id=repeat.page_id
      WHERE repeat.available_at<=? AND NOT ${retiredPrimarySourceSql('page.id', 'page.created_at')}
      ORDER BY repeat.available_at,repeat.page_id,repeat.template_id LIMIT 8`,
  ).bind(now).all<StoredTemplateRepeat>();
  let created = 0;
  for (const repeat of results) {
    try {
      if (await runTemplateRepeat(db, repeat, now)) created++;
    } catch (cause) {
      console.error('Database template repeat failed', repeat.page_id, repeat.template_id, cause);
      // Leave this occurrence due, with a delay so an invalid template cannot starve later jobs.
      await db.prepare(
        `UPDATE database_template_repeats SET available_at=? WHERE ${templateRepeatSlot}`,
      ).bind(now + 300_000, ...templateRepeatSlotValues(repeat)).run();
    }
  }
  return created;
}

async function linkedSettingsWithTemplateAccess(
  c: Context<AppEnv>,
  source: Page,
  raw: unknown,
  previous?: DbView,
): Promise<unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      permissionRank(await pagePermission(c.env.DB, c.get('userId'), source)) >= 3) return raw;
  return { ...raw, defaultTemplateId: previous?.defaultTemplateId };
}

async function openLinkedView(c: Context<AppEnv>, id: string, hostPageId?: string) {
  const link = (isLinkedViewId(id) ? await linkedView(c.env.DB, id) : null)
    ?? deny('Linked database view not found', 404);
  if (hostPageId !== undefined && link.page_id !== hostPageId)
    return deny('Linked database view not found', 404);
  const source = await allowed(c, link.source_id);
  const retired = await databasePrimarySourceRetired(c.env.DB, source);
  const page = (await getPage(c.env.DB, link.page_id)) ?? deny('Linked database view not found', 404);
  const permission = await pagePermission(c.env.DB, c.get('userId'), page);
  if ((page.type !== 'doc' && page.type !== 'database') || page.wrappedKey || page.workspaceId !== source.workspaceId || !permission)
    return deny('Linked database view not found', 404);
  if (page.type === 'database') {
    if (link.host_kind !== 'database' || page.id === source.id || retired) return deny('Linked database view not found', 404);
    const { data, raw } = await stored(c.env.DB, page, false);
    return { source, link, destination: page, destinationContent: raw, container: false,
      canConfigure: permissionRank(permission) >= 3 && !structureLockedFor(data, c.get('userId')) };
  }
  const content = await getPageContent(c.env.DB, page.id);
  if (link.host_kind !== 'document' || content?.type !== 'doc' || !content.content.includes(id) || !containsLinkedView(parseContent(content.content), id))
    return deny('Linked database view not found', 404);
  const container = retired && id === source.id && source.parentId === page.id;
  if (retired && !container) return deny('Linked database view not found', 404);
  return {
    source, link, destination: page, destinationContent: content.content, container,
    canConfigure: !container && permissionRank(permission) >= 3,
  };
}

async function databaseSourceHost(c: Context<AppEnv>, edit = false, hostId = c.req.param('id') ?? '') {
  const host = await allowed(c, hostId, edit);
  const workspaceId = c.get('workspaceId');
  if (workspaceId && host.workspaceId !== workspaceId) deny('Access denied', 403);
  return host;
}

async function editableDatabaseSourceHost(c: Context<AppEnv>, hostId?: string) {
  const host = await databaseSourceHost(c, true, hostId);
  const { data, raw } = await stored(c.env.DB, host, false);
  if (structureLockedFor(data, c.get('userId'))) throw new DatabaseStructureLockedError();
  return { host, raw };
}

/** A database-hosted view is authorized by both pages and has settings of its own. */
databaseRouter.get('/:id/linked-sources', async (c) => {
  try {
    const host = await databaseSourceHost(c);
    const db = c.env.DB, actor = c.get('userId');
    const primaryRetired = await databasePrimarySourceRetired(db, host);
    const canManage = permissionRank(await pagePermission(db, actor, host)) >= permissionRank('edit');
    const { results } = await db.prepare(`SELECT view.id,view.source_id,view.view_json,view.previous_view_id,(owned.source_id IS NOT NULL) AS owned
      FROM linked_database_views view LEFT JOIN database_owned_sources owned
        ON owned.source_id=view.source_id AND owned.host_id=view.page_id
      WHERE view.page_id=? AND view.host_kind='database' ORDER BY view.rowid`).bind(host.id)
      .all<{ id: string; source_id: string; view_json: string; previous_view_id: string | null; owned: number }>();
    const sources = new Map<string, Promise<Page | null>>();
    const views = await Promise.all(results.map(async (record): Promise<DatabaseSourceView | null> => {
      if (!sources.has(record.source_id)) sources.set(record.source_id, (async () => {
        const page = await getPage(db, record.source_id);
        return page?.type === 'database' && page.id !== host.id && !page.wrappedKey &&
          page.workspaceId === host.workspaceId && await pagePermission(db, actor, page) &&
          !await databasePrimarySourceRetired(db, page) ? page : null;
      })());
      const source = await sources.get(record.source_id);
      if (!source) return canManage && !record.owned ? { id: record.id } : null;
      const { id, name, type } = JSON.parse(record.view_json) as DbView;
      return { id: record.id, sourceId: source.id, sourceTitle: source.title, view: { id, name, type },
        ...(primaryRetired && !record.owned && record.previous_view_id && { previousViewId: record.previous_view_id }),
        ...(record.owned && { owned: true }) };
    }));
    c.header('Cache-Control', 'no-store');
    return c.json({ views: views.filter((view) => view !== null), ...(primaryRetired && { primaryRetired }) });
  } catch (error) { return errorResponse(c, error); }
});

databaseRouter.post('/:id/owned-sources', async (c) => {
  try {
    const { host, raw } = await editableDatabaseSourceHost(c);
    const body = await readBody(c) as { id?: unknown } | null;
    if (!isLinkedViewId(body?.id) || body.id === host.id) return deny('Invalid data source identifier');
    const { id } = body;
    const db = c.env.DB, actor = c.get('user');
    const requestHash = await requestFingerprint(JSON.stringify(['owned-database-source', host.id, host.createdAt, actor.id, id]));
    const matches = (entry: StoredLinkedView | null) => entry && entry.page_id === host.id &&
      entry.host_kind === 'database' && entry.source_id === id && entry.request_hash === requestHash;
    const previous = await linkedView(db, id);
    if (previous) {
      if (matches(previous) && await getPage(db, id)) return c.json({ id, sourceId: id });
      return deny('Data source identifier already used', 409);
    }
    if (await ownedDatabaseSourceHost(db, host.id)) return deny('Add the data source to its containing database', 409);
    const locale = c.get('locale');
    const initial = initialDatabaseData(locale === 'ko' ? '새 데이터 소스' : 'New data source', 'table', locale);
    try {
      await insertOwnedDatabaseSource(db, host, raw, id, initial, actor, requestHash);
    } catch (error) {
      if (matches(await linkedView(db, id)) && await getPage(db, id)) return c.json({ id, sourceId: id });
      if (error instanceof Error && /malformed JSON|UNIQUE constraint failed/i.test(error.message))
        return deny('Data sources changed. Open the settings again.', 409);
      throw error;
    }
    return c.json({ id, sourceId: id }, 201);
  } catch (error) { return errorResponse(c, error); }
});

async function trashOwnedDatabaseSource(c: Context<AppEnv>, sourceId: string, hostId: string, expectedViews: number | null) {
  const { host, raw } = await editableDatabaseSourceHost(c, hostId);
  const db = c.env.DB;
  if (await ownedDatabaseSourceHost(db, sourceId) !== host.id) return deny('Data source not found', 404);
  const source = await getPage(db, sourceId);
  if (source?.type !== 'database' || source.parentId !== host.id || source.workspaceId !== host.workspaceId)
    return deny('Data source not found', 404);
  try {
    const { trashIds } = await trashOwnedSource(db, { userId: c.get('userId'), workspaceId: host.workspaceId ?? null },
      source.id, { hostId: host.id, hostCreatedAt: host.createdAt, hostContent: raw, sourceCreatedAt: source.createdAt, expectedViews });
    if (!trashIds[0]) return deny('Data source not found', 404);
    return c.json({ success: true, trashId: trashIds[0] });
  } catch (error) {
    if (error instanceof LibraryPageActionError) {
      if (error.reason === 'unavailable') return deny('Data source is unavailable', 403);
      return deny('Data source changed. Open the settings again.', 409);
    }
    throw error;
  }
}

databaseRouter.delete('/:id/owned-sources/:sourceId', async (c) => {
  try {
    const count = Number(c.req.query('views'));
    if (!Number.isInteger(count) || count < 1 || count > 30) return deny('Invalid number of data source views');
    const hostId = c.req.param('id'), sourceId = c.req.param('sourceId');
    if (sourceId !== hostId) return await trashOwnedDatabaseSource(c, sourceId, hostId, count);
    const { host, raw } = await editableDatabaseSourceHost(c);
    const db = c.env.DB, actor = c.get('userId');
    const { data, raw: current } = await stored(db, host, false);
    if (current !== raw || visibleDatabaseSourceViews(data).length !== count || await databasePrimarySourceRetired(db, host))
      return deny('Data source changed. Open the settings again.', 409);
    const empty = initialDatabaseData(host.title, 'table', c.get('locale'));
    try {
      const { trashIds } = await trashDatabasePrimarySource(db, { userId: actor, workspaceId: host.workspaceId ?? null }, {
        host, raw, empty: JSON.stringify({ ...empty, structureLock: data.structureLock, revision: data.revision + 1 }),
        rowPageIds: data.rows.flatMap((row) => row.pageId ? [row.pageId] : []),
      });
      if (!trashIds[0]) return deny('Data source not found', 404);
      return c.json({ success: true, trashId: trashIds[0] });
    } catch (error) {
      if (error instanceof LibraryPageActionError) return deny('Keep at least one data source in the database. Reload the settings before retrying.', 409);
      throw error;
    }
  } catch (error) { return errorResponse(c, error); }
});

databaseRouter.post('/:id/owned-sources/:sourceId/move', async (c) => {
  try {
    const body = await readBody(c) as { id?: unknown; destinationId?: unknown; moveViews?: unknown; viewCount?: unknown } | null;
    if (!isLinkedViewId(body?.id) || typeof body.destinationId !== 'string' || !body.destinationId ||
        typeof body.moveViews !== 'boolean' || typeof body.viewCount !== 'number' ||
        !Number.isSafeInteger(body.viewCount) || body.viewCount < 1 || body.viewCount > 30)
      return deny('Invalid data source move');
    const { id, destinationId, moveViews, viewCount } = body;
    const hostId = c.req.param('id'), sourceId = c.req.param('sourceId');
    if (destinationId === hostId || destinationId === sourceId) return deny('Choose a different destination');
    const db = c.env.DB, actor = c.get('user');
    const requestHash = await requestFingerprint(JSON.stringify([hostId, sourceId, destinationId, moveViews, viewCount]));
    const receipt = async () => {
      const record = await databaseSourceMoveReceipt(db, id);
      if (!record) return null;
      if (record.actorId !== actor.id || record.requestHash !== requestHash) return deny('Move identifier already used', 409);
      return c.json({ databaseId: record.databaseId, viewId: record.viewId });
    };
    const previous = await receipt();
    if (previous) return previous;
    const { host, raw: hostContent } = await editableDatabaseSourceHost(c, hostId);
    if (await pagePermission(db, actor.id, host, false) !== 'full') return deny('Full access is required to move a data source', 403);
    const isPrimary = hostId === sourceId;
    const ownerHost = await ownedDatabaseSourceHost(db, sourceId);
    if (isPrimary ? !!ownerHost || await databasePrimarySourceRetired(db, host) : ownerHost !== host.id)
      return await receipt() ?? deny('Data source not found', 404);
    const [source, destination] = await Promise.all([getPage(db, sourceId), getPage(db, destinationId)]);
    if (source?.type !== 'database' || (!isPrimary && source.parentId !== host.id) || source.wrappedKey)
      return await receipt() ?? deny('Data source not found', 404);
    if (!destination || destination.workspaceId !== host.workspaceId || destination.wrappedKey ||
        permissionRank(await pagePermission(db, actor.id, destination, false)) < permissionRank('edit'))
      return deny('Destination is unavailable', 403);
    const destinationContent = await getPageContent(db, destination.id);
    if (!destinationContent || destinationContent.type !== destination.type) return deny('Destination is unavailable', 409);
    if (destination.type === 'database') {
      if (await ownedDatabaseSourceHost(db, destination.id)) return deny('Choose the database that contains this source', 409);
      const { data, raw } = await stored(db, destination, false);
      if (raw !== destinationContent.content) return deny('Destination changed. Reload before moving the data source.', 409);
      if (structureLockedFor(data, actor.id)) throw new DatabaseStructureLockedError();
    }
    const { data, raw: sourceContent } = await stored(db, source, false);
    const primaryViews = isPrimary ? visibleDatabaseSourceViews(data) : [];
    const views = isPrimary ? primaryViews.map((view) => {
      const id = crypto.randomUUID();
      return { id, view_json: JSON.stringify({ ...view, id }), previous_view_id: view.id };
    }) : (await db.prepare(`SELECT id,view_json,previous_view_id FROM linked_database_views
      WHERE page_id=? AND source_id=? AND host_kind='database' ORDER BY rowid`)
      .bind(host.id, source.id).all<DatabaseSourceMoveView>()).results;
    if (views.length !== viewCount) return await receipt() ?? deny('Source views changed. Open the settings again.', 409);
    const savedViews = !moveViews ? [] : isPrimary && destination.type === 'doc' ? primaryViews :
      views.map(({ view_json, previous_view_id }) => {
        const view = JSON.parse(view_json) as DbView;
        const native = destination.type === 'doc' && (view.type === 'form' || view.type === 'dashboard') &&
          data.views.find(({ id, type }) => id === previous_view_id && type === view.type);
        return native || linkedViewForCurrentSchema(view, data);
      });
    const initialTable = initialDatabaseData(source.title, 'table', c.get('locale')).views[0]!;
    const arrivalView = savedViews.some(({ type }) => type === 'table') ? undefined : withDefaultSubItemFilter(
      validateLinkedDatabaseView({ ...initialTable, id, propertyOrder: data.schema.properties.map(({ id }) => id) }, data),
      data.subItemsEnabled,
    );
    const viewId = arrivalView?.id ?? (isPrimary && destination.type === 'doc' ? data.defaultViewId : savedViews[0]!.id);
    const movedSource = isPrimary ? { ...source, id: crypto.randomUUID() } : source;
    const result = { databaseId: destination.type === 'database' ? destination.id : movedSource.id, viewId };
    const write: DatabaseSourceMoveWrite = { id, requestHash, host, source, destination, hostContent, sourceContent,
      destinationContent, views, moveViews, arrivalView, result };
    if (isPrimary) {
      const empty = initialDatabaseData(host.title, 'table', c.get('locale'));
      const rowPages = data.rows.flatMap(({ pageId }) => pageId ? [pageId] : []);
      const detached = destination.type === 'doc' && arrivalView ? {
        views: [arrivalView, ...data.views],
        defaultViewId: viewId,
        ...(!moveViews && { retainedSourceViewIds: data.views.map(({ id }) => id) }),
      } : {};
      const content = JSON.stringify(normalizeDatabase({ ...data, ...detached, revision: data.revision + 1 }));
      if (new TextEncoder().encode(content).byteLength > 4 * 1024 * 1024)
        return deny('Database is too large', 409);
      write.primary = { id: movedSource.id, rowPages, sourceContent: content,
        emptyHostContent: JSON.stringify({ ...empty, structureLock: data.structureLock, revision: data.revision + 1 }) };
    }
    if (destination.type === 'doc') {
      write.destinationBlocks = databaseSourceDestinationBlocks(destinationContent.content, id, movedSource);
    }
    if (destination.type === 'doc' && !isPrimary) {
      const moved = [...(arrivalView ? [arrivalView] : []), ...savedViews];
      // Omit the unused backing table, but preserve views configured through its direct URL.
      const baseline = JSON.stringify({ ...initialTable, name: '' });
      const existing = data.views.filter((view) => !moved.some(({ id }) => id === view.id) &&
        (!['표', 'Table'].includes(view.name) || JSON.stringify({ ...view, name: '' }) !== baseline));
      const next = normalizeDatabase({ ...data, views: [...moved, ...existing], defaultViewId: viewId, revision: data.revision + 1 });
      write.nextSourceContent = JSON.stringify(next);
      if (new TextEncoder().encode(write.nextSourceContent).byteLength > 4 * 1024 * 1024)
        return deny('Database is too large', 409);
    }
    try {
      if (write.destinationBlocks && c.env.MOVE_DATABASE_SOURCE_TO_DOCUMENT)
        c.env.MOVE_DATABASE_SOURCE_TO_DOCUMENT(write, actor);
      else await commitDatabaseSourceMove(db, write, actor);
      if (write.destinationBlocks) await refreshRoom(c.env, write.destination.id);
    } catch (error) {
      const replay = await receipt();
      if (replay) return replay;
      if (error instanceof DatabaseSourceMoveConflict || error instanceof DatabaseBlockConflict ||
          (error instanceof Error && /malformed JSON|UNIQUE constraint failed/i.test(error.message)))
        return deny('Source or destination changed. Reload before moving the data source.', 409);
      throw error;
    }
    return c.json(result);
  } catch (error) {
    if (error instanceof DatabaseBlockConflict || error instanceof DatabaseSourceMoveConflict) return deny(error.message, 409);
    return errorResponse(c, error);
  }
});

databaseRouter.post('/:id/linked-sources', async (c) => {
  try {
    const { host, raw } = await editableDatabaseSourceHost(c);
    const body = await readBody(c) as { id?: unknown; sourceId?: unknown; viewId?: unknown } | null;
    if (!body || !isLinkedViewId(body.id) || typeof body.sourceId !== 'string' || body.sourceId === host.id ||
        (body.viewId !== undefined && !isLinkedViewId(body.viewId))) return deny('Invalid linked data source');
    const db = c.env.DB, actor = c.get('userId');
    const source = await allowed(c, body.sourceId);
    if (await databasePrimarySourceRetired(db, source)) return deny('Choose an active data source', 409);
    if (source.workspaceId !== host.workspaceId) return deny('Linked data source is unavailable', 404);
    const requestHash = await requestFingerprint(JSON.stringify(['database-source', host.id, source.id, body.viewId]));
    const matches = (entry: StoredLinkedView | null) => entry && entry.page_id === host.id &&
      entry.host_kind === 'database' && entry.source_id === source.id && entry.request_hash === requestHash;
    const previous = await linkedView(db, body.id);
    if (previous) return matches(previous) ? c.json({ id: body.id }) : deny('Linked view ID already used', 409);
    const { data } = await stored(db, source, false);
    const original = body.viewId ? await linkedView(db, body.viewId) : null;
    if (body.viewId && (!original || original.host_kind !== 'database' || original.page_id !== host.id || original.source_id !== source.id))
      return deny('Linked view not found', 404);
    const sourceView = original ? linkedViewForCurrentSchema(JSON.parse(original.view_json) as DbView, data) : undefined;
    const base = sourceView ? { ...sourceView, name: `${sourceView.name.slice(0, 95)} (1)` } : {
      name: c.get('locale') === 'ko' ? '표' : 'Table', type: 'table', filters: [], sorts: [],
    };
    const view = withDefaultSubItemFilter(
      validateLinkedDatabaseView(await linkedSettingsWithTemplateAccess(c, source, { ...base, id: body.id }), data),
      !sourceView && data.subItemsEnabled,
    );
    const result = await db.prepare(`INSERT OR IGNORE INTO linked_database_views(id,source_id,page_id,view_json,request_hash,host_kind)
      SELECT ?,source.id,host.id,?,?,'database'
      FROM pages_meta host JOIN page_content content ON content.page_id=host.id AND content.type='database'
      JOIN pages_meta source ON source.workspace_id IS host.workspace_id
      WHERE host.id=? AND host.created_at=? AND host.type='database' AND host.wrapped_key IS NULL AND content.content=?
        AND source.id=? AND source.created_at=? AND source.type='database' AND source.wrapped_key IS NULL
        AND (${pagePermissionRankQuery(false, 'host.id')})>=?
        AND (${pagePermissionRankQuery(true, 'source.id')})>=1
        AND ${databaseHostedViewCount('host.id')}<30`)
      .bind(body.id, JSON.stringify(view), requestHash, host.id, host.createdAt, raw, source.id, source.createdAt,
        actor, actor, actor, actor, permissionRank('edit'), actor, actor, actor, actor).run();
    if (!result.meta.changes && !matches(await linkedView(db, body.id))) return deny('Data sources changed. Open the settings again.', 409);
    return c.json({ id: body.id });
  } catch (error) { return errorResponse(c, error); }
});

databaseRouter.delete('/:id/linked-sources/:linkId', async (c) => {
  try {
    const { host, raw } = await editableDatabaseSourceHost(c);
    const linkId = c.req.param('linkId');
    if (!isLinkedViewId(linkId)) return deny('Invalid linked view identifier');
    const db = c.env.DB, actor = c.get('userId');
    const existing = await linkedView(db, linkId);
    if (existing?.page_id !== host.id || existing.host_kind !== 'database') return c.json({ success: true });
    const allViews = c.req.query('source') === '1' ? 1 : 0;
    const result = await db.prepare(`DELETE FROM linked_database_views WHERE page_id=? AND host_kind='database'
      AND (id=? OR (?=1 AND source_id=?))
      AND (NOT EXISTS(SELECT 1 FROM database_owned_sources owned WHERE owned.source_id=? AND owned.host_id=?)
        OR (?=0 AND (SELECT count(*) FROM linked_database_views sibling
          WHERE sibling.page_id=? AND sibling.source_id=? AND sibling.host_kind='database')>1))
      AND EXISTS(SELECT 1 FROM pages_meta host JOIN page_content content ON content.page_id=host.id AND content.type='database'
        WHERE host.id=? AND host.created_at=? AND host.type='database' AND host.wrapped_key IS NULL AND content.content=?
          AND (${pagePermissionRankQuery(false, 'host.id')})>=?)`)
      .bind(host.id, linkId, allViews, existing.source_id, existing.source_id, host.id, allViews,
        host.id, existing.source_id, host.id, host.createdAt, raw, actor, actor, actor, actor, permissionRank('edit')).run();
    if (!result.meta.changes) {
      const existing = await linkedView(db, linkId);
      if (existing?.page_id === host.id) return deny('Data sources changed. Open the settings again.', 409);
    }
    return c.json({ success: true });
  } catch (error) { return errorResponse(c, error); }
});

databaseRouter.post('/linked/:linkId/properties', async (c) => {
  try {
    const db = c.env.DB,
      actorId = c.get('userId'),
      linkId = c.req.param('linkId'),
      body = await readBody(c) as { viewRevision?: unknown; operation?: DbLinkedPropertyOperation } | null;
    const operation = body?.operation;
    if (!operation || typeof body?.viewRevision !== 'string' ||
        (operation.type !== 'property.add' && operation.type !== 'property.duplicate'))
      return deny('Invalid linked property operation');
    if (operation.type === 'property.add' &&
        (!operation.property || typeof operation.property.id !== 'string' ||
         (operation.anchorId != null && typeof operation.anchorId !== 'string') ||
         (operation.side !== undefined && operation.side !== 'left' && operation.side !== 'right') ||
         (operation.anchorId != null && operation.side === undefined)))
      return deny('Invalid linked property placement');
    if (operation.type === 'property.duplicate' &&
        (typeof operation.id !== 'string' || typeof operation.newId !== 'string'))
      return deny('Invalid linked property duplicate');

    const propertyId = operation.type === 'property.add' ? operation.property.id : operation.newId;
    const anchorId = operation.type === 'property.add' ? operation.anchorId ?? null : operation.id;
    const side = operation.type === 'property.add' ? operation.side ?? 'right' : 'right';
    const stale = () => deny('The linked table changed. Reload before editing its properties.', 409);

    if (operation.type === 'property.add' && operation.inverseName !== undefined) {
      const { source } = await openLinkedView(c, linkId);
      const result = await configureDatabaseReciprocalRelation(c, source.id, operation, {
        id: linkId, viewRevision: body.viewRevision, anchorId, side,
      });
      return c.json({ propertyId, revision: result.data.revision, viewRevision: result.viewRevision });
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const { source, link, destination, destinationContent, canConfigure } = await openLinkedView(c, linkId);
      if (!canConfigure) return deny('Destination document is read-only', 403);
      if ((JSON.parse(link.view_json) as DbView).type === 'form') return deny('Edit properties in the original form database', 400);
      const workspaceId = c.get('workspaceId');
      if (workspaceId && workspaceId !== source.workspaceId) return deny('Access denied', 403);
      const [sourcePermission, destinationPermission] = await Promise.all([
        pagePermission(db, actorId, source, false), pagePermission(db, actorId, destination, false),
      ]);
      if (permissionRank(sourcePermission) < permissionRank('edit')) return deny('Source database is read-only', 403);
      if (permissionRank(destinationPermission) < permissionRank('edit')) return deny('Destination document is read-only', 403);

      const old = await stored(db, source);
      const rawView = JSON.parse(link.view_json) as DbView;
      const view = linkedViewForCurrentSchema(rawView, old.data);
      if (view.type !== 'table') return deny('This operation requires a linked table', 409);
      const viewRevision = await requestFingerprint(link.view_json);
      const existing = old.data.schema.properties.some(({ id }) => id === propertyId);
      if (!existing && viewRevision !== body.viewRevision) return stale();
      const action: DbMutation = operation.type === 'property.duplicate'
        ? { type: operation.type, id: operation.id, newId: propertyId, viewId: view.id }
        : {
            type: operation.type,
            property: operation.property,
            ...(anchorId !== null && { placement: { viewId: view.id, anchorId, side } }),
          };
      // Reuse the same schema and placement rules as a source table, but
      // give them the linked view alone. The source's saved views keep their order.
      const applied = applyDatabaseMutation({ ...old.data, views: [view], defaultViewId: view.id }, action, actorId);
      if (applied.revision === old.data.revision) {
        const index = view.propertyOrder.indexOf(propertyId);
        const anchorIndex = anchorId === null ? -1 : view.propertyOrder.indexOf(anchorId);
        const alreadyPlaced = anchorId === null ? index === view.propertyOrder.length - 1
          : anchorIndex >= 0 && index === anchorIndex + (side === 'right' ? 1 : -1);
        const matchingWidth = operation.type !== 'property.duplicate' || view.widths[propertyId] === view.widths[operation.id];
        if (rawView.propertyOrder?.includes(propertyId) && alreadyPlaced && matchingWidth &&
            !view.hiddenProperties.includes(propertyId))
          return c.json({ propertyId, revision: old.data.revision, viewRevision });
        return stale();
      }
      if (viewRevision !== body.viewRevision) return stale();

      const next = normalizeDatabase({ ...applied, views: old.data.views, defaultViewId: old.data.defaultViewId });
      await validateReferences(db, actorId, source, next, old.data);
      const viewJson = JSON.stringify(applied.views[0]);
      if (await commit(db, source, old, next, [], true, undefined, workspaceActivityActor(c.get('user')), {
        linkedViewWrite: { id: linkId, oldViewJson: link.view_json, viewJson, destination, destinationContent, actorId },
        editorId: actorId,
      })) return c.json({ propertyId, revision: next.revision, viewRevision: await requestFingerprint(viewJson) });
    }
    return stale();
  } catch (error) {
    return errorResponse(c, error);
  }
});

async function reorderLinkedViewRows(c: Context<AppEnv>) {
  try {
    const db = c.env.DB, actorId = c.get('userId'), linkId = c.req.param('linkId')!;
    const body = await readBody(c) as { action?: DbMutation; viewRevision?: unknown } | null;
    if (!body?.action || !isDatabaseViewRowOrderMutation(body.action) || body.action.id !== linkId || typeof body.viewRevision !== 'string')
      return deny('Invalid linked view row move');
    const { source, link, canConfigure, destination, destinationContent } = await openLinkedView(c, linkId);
    if (!canConfigure) return deny('Destination document is read-only', 403);
    if (permissionRank(await pagePermission(db, actorId, source, false)) < permissionRank('edit'))
      return deny('Source database is read-only', 403);
    const history = await requestedRowHistory(body.action, actorId);
    const previousResult = async () => {
      if (!history) return;
      const entry = await databaseRowHistoryEntry(db, source, history.id);
      if (!entry) return;
      if (entry.actor_id !== actorId || entry.action_hash !== history.hash)
        return deny('This row order history entry was already used', 409);
      return { id: history.id, state: entry.state, changed: !!entry.changed };
    };
    const receipt = await previousResult();
    if (receipt) return c.json({ success: true, rowHistory: receipt });
    if (await requestFingerprint(link.view_json) !== body.viewRevision)
      return deny('The linked view changed. Refresh before moving the rows.', 409);

    const old = await stored(db, source);
    const view = linkedViewForCurrentSchema(JSON.parse(link.view_json) as DbView, old.data);
    const boardMove = body.action.type === 'view.row.boardMove';
    if (view.type !== (boardMove ? 'board' : 'table')) return deny(boardMove ? 'Board view required' : 'Table view required');
    // The linked view has its own layout. The source only receives the row edits.
    const applied = applyDatabaseMutation({ ...old.data, structureLock: undefined, views: [view], defaultViewId: view.id }, body.action, actorId);
    const changed = applied.revision !== old.data.revision;
    if (!changed && !history) return c.json({ success: true });
    const requested = normalizeDatabase({ ...applied, structureLock: old.data.structureLock, views: old.data.views, defaultViewId: old.data.defaultViewId });
    const plans = await planDatabaseReciprocalWrites(c, [{ page: source, previous: old, data: requested }]);
    const next = plans.get(source.id)!.data;
    const reciprocal = plans.size > 1 || next !== requested;
    if (reciprocal) await validateDatabaseReciprocalWrites(db, actorId, plans);
    else await validateReferences(db, actorId, source, next, old.data);
    const viewJson = JSON.stringify(applied.views[0]);
    const parentDiff = history && body.action.type === 'view.row.parentMove' && databaseRowParentHistoryDiff(old.data, applied);
    const diff = history && (boardMove ? databaseBoardMoveHistoryDiff(old.data, next, view, applied.views[0]!, true)
      : parentDiff || databaseViewOrderHistoryDiff(view, applied.views[0]!, true));
    const rowHistory = history && { ...history, changed: !!(diff?.edits.length || diff?.parents?.length || diff?.viewOrder), diff };
    const options: DatabaseCommitOptions = {
      linkedViewWrite: { id: linkId, oldViewJson: link.view_json, viewJson, destination, destinationContent, actorId },
      editorId: actorId,
      trackRowEdits: boardMove || body.action.type === 'view.row.groupMove' || body.action.type === 'view.row.parentMove',
      rowHistory,
    };
    const committed = reciprocal ? await commitDatabaseReciprocalWrites(c, plans, source.id, options)
      : await commit(db, source, old, next, [], changed, undefined, workspaceActivityActor(c.get('user')), options);
    if (!committed) {
      const previous = await previousResult();
      if (previous) return c.json({ success: true, rowHistory: previous });
      return deny('The database or linked view changed. Refresh before moving the rows.', 409);
    }
    return c.json({ success: true, ...(rowHistory && { rowHistory: { id: rowHistory.id, state: 'applied', changed: rowHistory.changed } }) });
  } catch (error) {
    return errorResponse(c, error);
  }
}
databaseRouter.post('/linked/:linkId/row-group-move', reorderLinkedViewRows);
databaseRouter.post('/linked/:linkId/row-move', reorderLinkedViewRows);

// A slash-created child has a companion view for switching to inline display.
// The companion keeps the source ID even after a move. Its host then differs
// from the current parent. Keep customized views on their own linked route.
const initialTableViews = (['ko', 'en'] as const).map(locale => initialDatabaseData('', 'table', locale).views[0]!);

databaseRouter.get('/linked/:linkId', async (c) => {
  try {
    const { source, link, canConfigure, container } = await openLinkedView(c, c.req.param('linkId'), c.req.query('hostPageId'));
    const { data } = await stored(c.env.DB, source);
    const savedView = JSON.parse(link.view_json) as DbView;
    const editsSourceView = savedView.type === 'form' || savedView.type === 'dashboard';
    const native = editsSourceView && data.views.find(({ id, type }) => id === link.previous_view_id && type === savedView.type);
    const view = linkedViewForCurrentSchema(native ? { ...native, id: savedView.id } : savedView, data);
    c.header('Cache-Control', 'no-store');
    return c.json({
      sourceId: source.id,
      ...(link.previous_source_id && { previousSourceId: link.previous_source_id }),
      ...(native && { sourceViewId: native.id }),
      ...(link.host_kind === 'document' && source.id === c.req.param('linkId') &&
        initialTableViews.some(initial =>
          link.view_json === JSON.stringify({ ...initial, id: source.id })) && { openSourcePage: true }),
      data: await decorate(c, source, { ...data, ...(editsSourceView && { rows: [] }), views: [view], defaultViewId: view.id },
        canConfigure && !editsSourceView, data),
      viewRevision: await requestFingerprint(link.view_json),
      canConfigure: canConfigure && !editsSourceView,
      ...(container && { container }),
    });
  } catch (error) {
    return errorResponse(c, error);
  }
});

async function sourceViewTemplates(db: D1Database, source: Page, data: DbData) {
  const owner = await ownedDatabaseSourceHost(db, source.id);
  const entries = owner
    ? (await db.prepare(`SELECT id,view_json FROM linked_database_views
      WHERE page_id=? AND source_id=? AND host_kind='database' ORDER BY rowid`)
      .bind(owner, source.id).all<DatabaseSourceMoveView>()).results
      .map((record) => ({ view: JSON.parse(record.view_json) as DbView, record }))
    : visibleDatabaseSourceViews(data).map((view) => ({ view, record: null }));
  return { owner, entries: entries.filter(({ view }) => view.type !== 'form' && view.type !== 'dashboard') };
}

databaseRouter.get('/linked/:linkId/copy-views', async (c) => {
  try {
    const { source, link, canConfigure } = await openLinkedView(c, c.req.param('linkId'));
    if (!canConfigure) return deny('Linked view cannot be configured', 403);
    const { data } = await stored(c.env.DB, source, false);
    const { entries } = await sourceViewTemplates(c.env.DB, source, data);
    c.header('Cache-Control', 'no-store');
    return c.json({ views: entries.map(({ view: { id, name, type } }) => ({ id, name, type })),
      viewRevision: await requestFingerprint(link.view_json) });
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.post('/linked/:linkId/copy-view', async (c) => {
  try {
    const id = c.req.param('linkId');
    const { source, link, canConfigure, destination, destinationContent } = await openLinkedView(c, id);
    if (!canConfigure) return deny('Linked view cannot be configured', 403);
    const body = await readBody(c) as { sourceViewId?: unknown; viewRevision?: unknown } | null;
    if (typeof body?.sourceViewId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(body.sourceViewId) ||
        typeof body.viewRevision !== 'string') return deny('Invalid source view selection');
    const current = JSON.parse(link.view_json) as DbView;
    if (current.type === 'form' || current.type === 'dashboard') return deny('Edit this view in its source database', 409);
    const db = c.env.DB, actor = c.get('userId');
    const { data, raw } = await stored(db, source, false);
    const { owner, entries } = await sourceViewTemplates(db, source, data);
    const template = entries.find(({ view }) => view.id === body.sourceViewId);
    if (!template) return deny('Source view not found', 404);
    const candidate = { ...linkedViewForCurrentSchema(template.view, data), id };
    const view = validateLinkedDatabaseView(await linkedSettingsWithTemplateAccess(c, source, candidate), data);
    const next = JSON.stringify(view);
    const revision = await requestFingerprint(link.view_json);
    if (next === link.view_json) return c.json({ viewRevision: revision });
    const conflict = () => deny('Source or linked view changed. Reopen the settings before copying.', 409);
    if (body.viewRevision !== revision) return conflict();
    const original = template.record && owner ? { ...template.record, owner } : null;
    const now = Date.now();
    const [updated] = await db.batch([
      db.prepare(`UPDATE linked_database_views SET view_json=? WHERE id=? AND view_json=? AND host_kind=?
        AND source_id=? AND page_id=?
        AND EXISTS(SELECT 1 FROM pages_meta dest JOIN page_content content ON dest.id=content.page_id
          WHERE dest.id=? AND dest.created_at=? AND dest.type=? AND dest.wrapped_key IS NULL
            AND content.type=dest.type AND content.content=? AND (${pagePermissionRankQuery(false, 'dest.id')})>=?)
        AND EXISTS(SELECT 1 FROM pages_meta source JOIN page_content content ON source.id=content.page_id
          WHERE source.id=? AND source.created_at=? AND source.type='database' AND source.wrapped_key IS NULL
            AND content.content=? AND NOT ${retiredPrimarySourceSql('source.id', 'source.created_at')}
            AND (${pagePermissionRankQuery(true, 'source.id')})>=1)
        ${original ? `AND EXISTS(SELECT 1 FROM database_owned_sources owned
          JOIN linked_database_views template ON template.page_id=owned.host_id AND template.source_id=owned.source_id
          WHERE owned.source_id=? AND owned.host_id=? AND template.id=? AND template.view_json=? AND template.host_kind='database')`
          : 'AND NOT EXISTS(SELECT 1 FROM database_owned_sources WHERE source_id=?)'}`)
        .bind(next, id, link.view_json, link.host_kind, source.id, destination.id, destination.id, destination.createdAt, destination.type, destinationContent,
          actor, actor, actor, actor, permissionRank('edit'), source.id, source.createdAt, raw, actor, actor, actor, actor,
          ...(original ? [source.id, original.owner, original.id, original.view_json] : [source.id])),
      db.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=? AND changes()=1').bind(now, destination.id),
      recordPageEditor(db, destination.id, actor, now, true),
    ]);
    if (!updated?.meta.changes) return conflict();
    return c.json({ viewRevision: await requestFingerprint(next) });
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.patch('/linked/:linkId', async (c) => {
  try {
    const id = c.req.param('linkId');
    const { source, link, canConfigure, destination, destinationContent } = await openLinkedView(c, id);
    if (!canConfigure) return deny('Destination document is read-only', 403);
    const linkedType = (JSON.parse(link.view_json) as DbView).type;
    if (linkedType === 'form') return deny('Edit views in the original form database', 400);
    if (linkedType === 'dashboard') return deny('Edit the dashboard in its source database', 400);
    const body = (await readBody(c)) as { view?: unknown; colorOperation?: unknown; viewRevision?: unknown } | null;
    if (!body || typeof body.viewRevision !== 'string' ||
        (body.view === undefined) === (body.colorOperation === undefined))
      return deny('Invalid linked database settings');
    const { data, raw: sourceRevision } = await stored(c.env.DB, source);
    const previous = linkedViewForCurrentSchema(JSON.parse(link.view_json) as DbView, data);
    let requestedView = body.view;
    const colorOperation = body.colorOperation as { id?: string; beforeId?: string; rule?: { condition?: { id?: string } } } | undefined;
    const submitted = requestedView as { conditionalColors?: unknown } | null | undefined;
    const previousRules = previous.conditionalColors ?? [];
    if ((colorOperation || Array.isArray(submitted?.conditionalColors)) && previousRules.some(({ condition }) => {
      const property = data.schema.properties.find(({ id }) => id === condition.propertyId);
      return property && (property.type === 'relation' || conditionalColorUsesPeople(property));
    })) {
      const projected = await decorate(c, source, { ...data, views: [previous], defaultViewId: id }, canConfigure, data);
      const visible = new Set(projected.views[0]?.conditionalColors?.map(({ condition }) => condition.id));
      const hidden = new Set(previousRules.filter(({ condition }) => !visible.has(condition.id))
        .map(({ condition }) => condition.id));
      const mentioned = [colorOperation?.id, colorOperation?.beforeId, colorOperation?.rule?.condition?.id];
      if (mentioned.some((ruleId) => ruleId && hidden.has(ruleId)))
        return deny('The conditional color no longer exists', 409);
      if (hidden.size && Array.isArray(submitted?.conditionalColors)) {
        const supplied = submitted.conditionalColors.filter((rule) => !hidden.has(rule?.condition?.id));
        let next = 0;
        requestedView = {
          ...submitted,
          conditionalColors: [
            ...previousRules.flatMap((rule) => hidden.has(rule.condition.id) ? [rule]
              : next < supplied.length ? [supplied[next++]] : []),
            ...supplied.slice(next),
          ],
        };
      }
    }
    const view = body.colorOperation !== undefined
      ? applyDatabaseConditionalColorOperation(previous, data, body.colorOperation)
      : withDefaultSubItemFilter(
          validateLinkedDatabaseView(await linkedSettingsWithTemplateAccess(c, source, requestedView, previous), data, previous),
          data.subItemsEnabled && !supportsNestedSubItems(previous.type),
        );
    if (view.id !== id) return deny('Invalid linked database view ID');
    const serialized = JSON.stringify(view);
    if (equal(view, previous))
      return c.json({ success: true, viewRevision: await requestFingerprint(link.view_json) });
    if (body.viewRevision !== await requestFingerprint(link.view_json))
      return deny('Linked view settings changed. Reopen the settings to edit the latest version.', 409);
    const changedColors = body.colorOperation !== undefined || !equal(previous.conditionalColors, view.conditionalColors);
    const changedSorts = !equal(previous.sorts, view.sorts);
    const db = c.env.DB, actorId = c.get('userId'), now = Date.now();
    const update = db.prepare(`UPDATE linked_database_views SET view_json=? WHERE id=? AND view_json=?
        AND EXISTS(SELECT 1 FROM pages_meta WHERE id=? AND created_at=? AND type=? AND wrapped_key IS NULL)
        AND EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND type=? AND content=?)
        AND (${pagePermissionRankQuery(true)})>=?
        ${changedColors ? "AND EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND type='database' AND content=?)"
          : changedSorts ? `AND EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND type='database'
            AND json_extract(content,'$.schema')=json_extract(?,'$.schema'))` : ''}`)
      .bind(serialized, id, link.view_json, destination.id, destination.createdAt, destination.type, destination.id, destination.type, destinationContent,
        destination.id, actorId, actorId, actorId, actorId, permissionRank('edit'),
        ...(changedColors || changedSorts ? [source.id, sourceRevision] : []));
    const [committed] = await db.batch([update,
      db.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=? AND changes()=1').bind(now, destination.id),
      recordPageEditor(db, destination.id, actorId, now, true),
    ]);
    if (!committed?.meta.changes) return deny('Linked view settings changed. Reopen the settings to edit the latest version.', 409);
    return c.json({ success: true, viewRevision: await requestFingerprint(serialized) });
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.post('/:id/linked', async (c) => {
  try {
    const source = await allowed(c, c.req.param('id'));
    const body = (await readBody(c)) as {
      id?: unknown; pageId?: unknown; view?: unknown; insertInEditor?: unknown; anchorId?: unknown;
    } | null;
    if (!body || !isLinkedViewId(body.id) || typeof body.pageId !== 'string' ||
        (body.insertInEditor !== undefined && typeof body.insertInEditor !== 'boolean') ||
        (body.anchorId !== undefined && (!isDocumentBlockId(body.anchorId) || body.insertInEditor)))
      return deny('Invalid linked database view');
    const page = await getPage(c.env.DB, body.pageId);
    if (!page || page.type !== 'doc' || page.wrappedKey || source.workspaceId !== page.workspaceId ||
        permissionRank(await pagePermission(c.env.DB, c.get('userId'), page)) < 3)
      return deny('Destination is not an editable document in this workspace', 403);
    const id = body.id;
    const requestHash = await requestFingerprint(
      (body.insertInEditor ? 'editor:' : body.anchorId ? `anchor:${body.anchorId}:` : '') + JSON.stringify(body.view ?? null),
    );
    const matches = (link: StoredLinkedView) =>
      link.host_kind === 'document' && link.source_id === source.id && link.page_id === page.id && link.request_hash === requestHash;
    const initial = await linkedView(c.env.DB, id);
    if (initial) {
      if (!matches(initial)) return deny('Linked database view ID already used', 409);
      return c.json({ id, pageId: page.id });
    }
    if (await databasePrimarySourceRetired(c.env.DB, source)) return deny('Choose an active data source', 409);
    const { data } = await stored(c.env.DB, source);
    const view = withDefaultSubItemFilter(
      validateLinkedDatabaseView(await linkedSettingsWithTemplateAccess(c, source, body.view), data),
      data.subItemsEnabled,
    );
    if (view.id !== id) return deny('Invalid linked database view ID');
    const write = { id, sourceId: source.id, pageId: page.id, viewJson: JSON.stringify(view), requestHash, anchorId: body.anchorId };
    try {
      if (body.insertInEditor)
        await c.env.DB.prepare(LINKED_VIEW_INSERT).bind(...linkedViewInsertValues(write)).run();
      else if (c.env.APPEND_LINKED_DATABASE_VIEW) c.env.APPEND_LINKED_DATABASE_VIEW(write, c.get('userId'));
      else {
        await appendLinkedViewToDocument(c.env.DB, write, c.get('userId'));
        await refreshRoom(c.env, write.pageId);
      }
    } catch (error) {
      const committed = await linkedView(c.env.DB, id);
      if (!committed || !matches(committed)) {
        if (error instanceof LinkedDatabaseBlockPendingError)
          return c.json({ error: error.message, code: 'database-block-pending' }, 409);
        return deny(error instanceof Error ? error.message : 'Could not save linked database view', 409);
      }
    }
    return c.json({ id, pageId: page.id });
  } catch (error) {
    return errorResponse(c, error);
  }
});
databaseRouter.get('/:id/views', async (c) => {
  try {
    const page = await allowed(c, c.req.param('id'));
    const relatedTo = c.req.query('relatedTo');
    const host = relatedTo && (relatedTo === page.id ? page : await getPage(c.env.DB, relatedTo));
    const relationHost = host && host.type === 'database' && !host.wrappedKey &&
      host.workspaceId === page.workspaceId && (host.id === page.id || await pagePermission(c.env.DB, c.get('userId'), host));
    const stored = await c.env.DB.prepare(
      `SELECT CASE WHEN json_valid(content)
         THEN CASE WHEN ? THEN json_extract(content, '$.views', '$.defaultViewId', '$.schema.properties')
           ELSE json_extract(content, '$.views', '$.defaultViewId') END
       END AS view_index
       FROM page_content WHERE page_id=? AND type='database'`,
    ).bind(relationHost ? 1 : 0, page.id).first<{ view_index: string | null }>();
    if (!stored) return deny('Database content not found', 404);
    if (!stored.view_index) return deny('Stored database is invalid', 409);
    const [rawViews, defaultViewId, properties] = JSON.parse(stored.view_index) as [unknown, unknown, unknown];
    const entries = rawViews ?? [{ id: 'default', name: 'Table', type: 'table' }];
    if (!Array.isArray(entries) || !entries.length || entries.length > 30)
      return deny('Stored database views are invalid', 409);
    const views = entries.map((raw: unknown) => {
      if (!raw || typeof raw !== 'object')
        return deny('Stored database views are invalid', 409);
      const view = raw as { id?: unknown; name?: unknown; type?: unknown };
      const type = DATABASE_VIEW_TYPES.find((entry) => entry === (view.type ?? 'table'));
      if (typeof view.id !== 'string' || typeof view.name !== 'string' || !type)
        return deny('Stored database views are invalid', 409);
      return { id: view.id, name: view.name, type };
    }).filter(({ type }) => !relatedTo || canUseDashboardView(type));
    const relations = relationHost && Array.isArray(properties)
      ? properties.flatMap((raw: Partial<DbProperty> | null) =>
        raw?.type === 'relation' && raw.relation?.databaseId === relatedTo &&
        typeof raw.id === 'string' && typeof raw.name === 'string'
          ? [{ id: raw.id, name: raw.name }] : [])
      : [];
    c.header('Cache-Control', 'no-store');
    return c.json({
      views,
      defaultViewId: views.find(({ id }) => id === defaultViewId)?.id ?? views[0]?.id ?? '',
      ...(relatedTo !== undefined && { relations }),
    });
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.get('/:id/property-comments', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const db = c.env.DB;
    const page = await allowed(c, c.req.param('id'));
    const scope = c.req.query('scope');
    if (scope !== undefined && scope !== 'page' && scope !== 'all') return deny('Invalid discussion scope');
    const includePage = scope !== undefined;
    const { data } = await stored(db, page, false);
    const rows = data.rows.flatMap(({ id, pageId }) => pageId ? [[id, pageId]] : []);
    const properties = scope === 'page' ? [] : data.schema.properties.filter((property) => supportsPropertyComments(property));
    if (!rows.length || (!includePage && !properties.length))
      return c.json({ items: [], ...(includePage && { rows: [] }) });
    const pageFilter = 'c.property_id IS NULL AND c.block_id IS NULL AND c.text_anchor_json IS NULL';
    const propertyFilter = 'c.property_id IS NOT NULL AND c.property_id IN (SELECT value FROM json_each(?))';
    const filter = scope === 'page' ? pageFilter
      : scope === 'all' ? `(${pageFilter} OR ${propertyFilter})` : propertyFilter;
    const { results } = await db.prepare(`
      WITH RECURSIVE discussion_messages(row_id, page_id, comment_id, property_id) AS (
        SELECT r.key, p.id, c.comment_id, c.property_id
        FROM json_each(?) r
        JOIN pages_meta p ON p.id = r.value
          AND p.parent_id = ? AND p.workspace_id IS ? AND p.type = 'doc'
          AND p.wrapped_key IS NULL AND p.scope IN ('personal', 'team')
        JOIN comments c ON c.page_id = p.id
        WHERE c.parent_id IS NULL AND c.resolved = 0
          AND ${filter}

        UNION ALL

        SELECT thread.row_id, reply.page_id, reply.comment_id, NULL
        FROM discussion_messages thread
        JOIN comments reply ON reply.page_id = thread.page_id AND reply.parent_id = thread.comment_id
        WHERE thread.property_id IS NULL
      )
      SELECT row_id AS rowId, property_id AS propertyId, COUNT(*) AS count
      FROM discussion_messages
      GROUP BY row_id, property_id
      ORDER BY row_id, property_id
    `).bind(JSON.stringify(Object.fromEntries(rows)), page.id, page.workspaceId ?? null,
      ...(scope === 'page' ? [] : [JSON.stringify(properties.map(({ id }) => id))]),
    ).all<{ rowId: string; propertyId: string | null; count: number }>();
    const items = results.flatMap(({ rowId, propertyId, count }) => propertyId === null ? [] : [{ rowId, propertyId, count }]);
    const pageCounts = results.flatMap(({ rowId, propertyId, count }) => propertyId === null ? [{ rowId, count }] : []);
    return c.json({ items, ...(includePage && { rows: pageCounts }) });
  } catch (error) {
    return errorResponse(c, error);
  }
});
databaseRouter.get('/:id', async (c) => {
  try {
    const page = await allowed(c, c.req.param('id'));
    const { data } = await stored(c.env.DB, page);
    c.header('ETag', `"db-${data.revision}"`);
    c.header('Cache-Control', 'no-store');
    const primaryRetired = await databasePrimarySourceRetired(c.env.DB, page);
    return c.json({ ...await decorate(c, page, data), ...(primaryRetired && { primaryRetired }) });
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.post('/:id/move', async (c) => {
  const t = c.get('t');
  try {
    const input = await readBody(c) as { parentId?: string | null } | null;
    if (!input || (input.parentId !== null &&
      (typeof input.parentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.parentId))))
      return c.json({ error: t('databaseMove.invalidDestination') }, 400);
    const page = await getPage(c.env.DB, c.req.param('id'));
    if (page?.type !== 'database') return c.json({ error: t('errors.notFound') }, 404);
    return c.json(await moveDatabase(c.env.DB, page, input.parentId, c.get('user'), c.get('workspaceId')));
  } catch (error) {
    if (error instanceof DatabaseMoveError) return c.json({ error: t(error.message) }, error.status);
    return errorResponse(c, error);
  }
});

async function allowedDatabaseDuplicate(c: Context<AppEnv>, id: string) {
  const db = c.env.DB, actorId = c.get('userId'), source = await allowed(c, id, true);
  const activeWorkspace = c.get('workspaceId');
  if ((activeWorkspace && activeWorkspace !== source.workspaceId) ||
      (source.workspaceId && !(await workspaceRole(db, source.workspaceId, actorId))) ||
      permissionRank(await pagePermission(db, actorId, source, false)) < permissionRank('edit'))
    return deny('Access denied', 403);
  if (source.parentId) {
    const parent = await getPage(db, source.parentId);
    if (parent?.type !== 'doc' || parent.wrappedKey || parent.workspaceId !== source.workspaceId ||
        parent.scope !== source.scope || parent.teamId !== source.teamId ||
        (source.scope === 'personal' && parent.ownerId !== source.ownerId) ||
        permissionRank(await pagePermission(db, actorId, parent, false)) < permissionRank('edit'))
      return deny('The parent page is not editable', 403);
    return { source, ownerId: parent.ownerId };
  }
  if (source.scope === 'team' && !(await db.prepare('SELECT 1 FROM team_members WHERE team_id=? AND user_id=?')
    .bind(source.teamId, actorId).first())) return deny('Access denied', 403);
  if (source.scope === 'personal' && source.ownerId !== actorId) return deny('Access denied', 403);
  return { source, ownerId: actorId };
}

function duplicateDashboard(view: DbView, sourceId: string, ids: ReadonlyMap<string, string>): DbView {
  if (!view.dashboard) return view;
  const remap = (id: string | undefined) => id === sourceId ? undefined : id && (ids.get(id) ?? id);
  return {
    ...view,
    dashboard: view.dashboard.map((row) => ({ ...row, widgets: row.widgets.map((widget) =>
      ({ ...widget, sourceId: remap(widget.sourceId) })) })),
    dashboardFilters: view.dashboardFilters?.flatMap((rule) => {
      if (rule.scope === 'shared') return [rule];
      const hasWidget = view.dashboard?.some(({ widgets }) => widgets.some(({ sourceId: widgetSource }) =>
        (widgetSource ?? sourceId) === (rule.sourceId ?? sourceId)));
      return hasWidget ? [{ ...rule, sourceId: remap(rule.sourceId) }] : [];
    }),
  };
}

async function planDatabaseDuplicateEntry(
  db: D1Database, actor: string, source: Page, destination: Page, withContent: boolean, ids: ReadonlyMap<string, string>,
  emptyDatabases: ReadonlySet<string>, original: Awaited<ReturnType<typeof stored>>,
  originalSchemas: ReadonlyMap<string, DbData>,
) {
  const { data, raw } = original;
  const clearedRelations = new Set(data.schema.properties.flatMap(({ id, relation }) =>
    relation && emptyDatabases.has(relation.databaseId) ? [id] : []));
  const copiedCells = (cells: DbRow['cells']) => clearedRelations.size
    ? Object.fromEntries(Object.entries(cells).map(([id, cell]) => [id, clearedRelations.has(id) ? [] : cell])) : cells;
  const rowTitles = titleProperty(data).id;
  const sourceRows = withContent ? data.rows : [];
  const documentIds = sourceRows.flatMap(({ pageId }) => pageId ? [pageId] : []);
  const sourceDocuments = await databaseDuplicateSourceDocuments(db, source, documentIds, actor);
  if (sourceDocuments.length !== documentIds.length) return deny('A row page is no longer available', 409);
  const sourceById = new Map(sourceDocuments.map((doc) => [doc.sourceId, doc]));
  const documents = new Map<string, DatabaseDuplicateDocument>();
  const date = new Date(destination.createdAt).toISOString();
  const rows = sourceRows.map((row, order) => {
    const { pageId, templateRequestHash: _receipt, uniqueNumber: _uniqueNumber, ...copy } = row;
    const doc = pageId && sourceById.get(pageId);
    if (doc) documents.set(row.id, { ...doc, id: ids.get(doc.sourceId) ?? deny('A row page changed', 409), order });
    const cells = copiedCells(copy.cells);
    return { ...copy, cells: doc ? { ...cells, [rowTitles]: doc.title } : cells,
      createdAt: date, updatedAt: date, createdBy: actor, updatedBy: actor };
  });
  const rowLayoutTabs = data.rowLayoutTabs && { ...data.rowLayoutTabs, tabs: data.rowLayoutTabs.tabs.flatMap((tab) => {
    const copy = ids.get(tab.sourceId);
    if (copy) return [{ ...tab, sourceId: copy }];
    // An external relation points to the original host database.
    return tab.relationPropertyId ? [] : [tab];
  }) };
  const templates = data.templates?.map((template) => ({ ...template, cells: copiedCells(template.cells) }));
  const draft = normalizeDatabase({ ...data, title: destination.title, revision: 0, rows, templates, rowLayoutTabs,
    uniqueIdCounter: undefined, structureLock: undefined, dateFilterSnapshot: undefined, publishedRowLayout: undefined,
    views: data.views.map((view) => withoutDatabaseFormSharing(duplicateDashboard(view, source.id, ids))),
    schema: { properties: data.schema.properties.map((prop) => {
      const relation = prop.relation;
      return relation ? { ...prop, relation: copyDatabaseRelation(
        source.id, prop, ids.get(relation.databaseId), originalSchemas.get(relation.databaseId),
      ) } : prop;
    }) },
  });
  const referencedIds = [
    ...draft.schema.properties.flatMap(({ relation }) => relation ? [relation.databaseId] : []),
    ...(draft.rowLayoutTabs?.tabs.map(({ sourceId }) => sourceId) ?? []),
    ...draft.views.flatMap(({ dashboard }) => dashboard?.flatMap(({ widgets }) =>
      widgets.flatMap(({ sourceId }) => sourceId ? [sourceId] : [])) ?? []),
  ];
  return { source, destination, raw, draft, documents, referencedIds };
}

databaseRouter.post('/:id/duplicate', async (c) => {
  try {
    const raw = await readBody(c) as Partial<DatabaseDuplicateRequest> | null;
    if (typeof raw?.withContent !== 'boolean' || typeof raw?.requestId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,120}$/.test(raw.requestId)) return deny('Invalid database duplication request');
    const request: DatabaseDuplicateRequest = { requestId: raw.requestId, withContent: raw.withContent };
    const db = c.env.DB, actor = c.get('user'), sourceId = c.req.param('id');
    let generation: number | undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      const { source, ownerId } = await allowedDatabaseDuplicate(c, sourceId);
      generation ??= source.createdAt;
      if (generation !== source.createdAt) return deny('The source database changed', 409);
      const previous = await databaseDuplicateReceipt(db, source, request);
      if (previous) {
        if (previous.actor_id !== actor.id || previous.with_content !== Number(request.withContent))
          return deny('This database duplication request was already used', 409);
        const copy = await getPage(db, previous.duplicate_id);
        if (copy?.type !== 'database' || copy.createdAt !== previous.duplicate_created_at ||
            copy.workspaceId !== source.workspaceId || !await pagePermission(db, actor.id, copy, false))
          return deny('The duplicated database is no longer available', 409);
        return c.json(copy, 201);
      }

      const stamp = Date.now();
      const baseTitle = source.title.trimEnd().slice(0, 996).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
      const title = `${baseTitle || (c.get('locale') === 'ko' ? '제목 없음' : 'Untitled')} (1)`;
      const destination: Page = {
        ...source, id: crypto.randomUUID(), title, ownerId, wrappedKey: null, createdAt: stamp, updatedAt: stamp,
      };
      const topology = await databaseDuplicateTopology(db, source.id);
      const owned = await Promise.all(topology.sourceIds.map((id) => getPage(db, id)));
      if (owned.some((entry) => entry?.type !== 'database' || entry.parentId !== source.id ||
          entry.workspaceId !== source.workspaceId || entry.wrappedKey)) continue;
      const originals = [source, ...owned.filter((entry): entry is Page => entry !== null)];
      const destinations = [destination, ...originals.slice(1).map((entry): Page => ({
        ...entry, id: crypto.randomUUID(), parentId: destination.id, scope: destination.scope, teamId: destination.teamId,
        ownerId, wrappedKey: null, createdAt: stamp, updatedAt: stamp,
      }))];
      const ids = new Map(originals.map((entry, index) => [entry.id, destinations[index]!.id]));
      const originalData = await Promise.all(originals.map((entry) => stored(db, entry, false)));
      const rowPages = request.withContent ? originalData.flatMap(({ data }) => data.rows.flatMap(({ pageId }) => pageId ? [pageId] : [])) : [];
      const subtree = await databaseDuplicateSubtree(db, rowPages, source.workspaceId ?? null, actor.id);
      if (subtree.some(({ readable }) => !readable)) return deny('A nested row page cannot be copied', 403);
      if (subtree.some(({ page, bodyType }) => ids.has(page.id) || (bodyType !== null && bodyType !== page.type) ||
          (page.type === 'database' && bodyType !== 'database'))) return deny('A nested row page has invalid content', 409);
      for (const { page } of subtree) ids.set(page.id, page.type === 'database' ? crypto.randomUUID() : newId());
      const nestedDatabases = subtree.filter(({ page }) => page.type === 'database').map(({ page }) => page);
      const emptyDatabases = new Set((request.withContent ? nestedDatabases : originals).map(({ id }) => id));
      const allDatabases = [...originals, ...nestedDatabases];
      const nestedData = await Promise.all(nestedDatabases.map((entry) => stored(db, entry, false)));
      const databases = [...originalData, ...nestedData];
      const originalSchemas = new Map(allDatabases.map(({ id }, index) => [id, databases[index]!.data]));
      const drafts = await Promise.all(allDatabases.map((entry, index) => {
        const target: Page = destinations[index] ?? { ...entry, id: ids.get(entry.id)!, parentId: ids.get(entry.parentId!)!,
          scope: destination.scope, teamId: destination.teamId, ownerId, wrappedKey: null, createdAt: stamp, updatedAt: stamp };
        return planDatabaseDuplicateEntry(db, actor.id, entry, target, request.withContent && index < originals.length,
          ids, emptyDatabases, databases[index]!, originalSchemas);
      }));
      const plannedDatabases = new Map(drafts.map(({ destination, draft }) => [destination.id, draft]));
      const externalIds = [...new Set(drafts.flatMap(({ referencedIds }) => referencedIds.filter((id) => !plannedDatabases.has(id))))];
      if (!await databaseDuplicateCanReadReferences(db, source, externalIds, actor.id))
        return deny('A related database is not accessible', 403);
      await Promise.all(drafts.map(({ destination, draft }) => validateReferences(db, actor.id, destination, draft, {
        ...draft, schema: { properties: [] }, rows: [], templates: undefined, rowLayoutTabs: undefined, views: [],
      }, draft.rows, plannedDatabases)));
      const copies = drafts.map(({ source, destination, raw, draft, documents }) => {
        for (const row of draft.rows) {
          const doc = documents.get(row.id);
          if (doc) row.pageId = doc.id;
        }
        const content = JSON.stringify(draft);
        if (new TextEncoder().encode(content).byteLength > 4 * 1024 * 1024) return deny('Database is too large');
        return { source, destination, raw, content, documents: [...documents.values()] };
      });
      const nestedTopologies = await Promise.all(allDatabases.slice(1).map(async ({ id }) => [id, await databaseDuplicateTopology(db, id)] as const));
      const topologyByHost = new Map([[source.id, topology] as const, ...nestedTopologies]);
      const documentPages = subtree.filter(({ page }) => page.type === 'doc');
      const blocksByPage = new Map(documentPages.map(({ page, raw }) => [page.id, readDatabaseBlockDocument(raw ?? '')]));
      const documentLinks = await databaseDuplicateDocumentViews(db, documentPages.map(({ page }) => page.id));
      const linksById = new Map(documentLinks.map((view) => [view.id, view]));
      const referencedDocumentViews = new Map<string, typeof documentLinks[number]>();
      for (const [pageId, blocks] of blocksByPage) {
        for (const { block } of flattenDocumentBlocks(blocks).values()) {
          if (block.props.linkedSnapshot) return deny('A nested published snapshot cannot be copied', 409);
          if (block.type !== 'linkedDatabase') continue;
          const linked = block.props.linkedViewId && linksById.get(block.props.linkedViewId);
          if (!linked || linked.hostId !== pageId) return deny('A nested linked database is unavailable', 409);
          referencedDocumentViews.set(linked.id, linked);
        }
      }
      const originalViews: Array<Omit<DatabaseDuplicateView, 'copyId' | 'copySourceId' | 'copyHostId' | 'copyViewJson'>> =
        [...[...topologyByHost].flatMap(([hostId, entry]) => entry.views.map((view) =>
          ({ ...view, hostId, hostKind: 'database' as const }))),
        ...[...referencedDocumentViews.values()].map((view) => ({ ...view, hostKind: 'document' as const }))];
      const views = originalViews.map((view): DatabaseDuplicateView => {
        const copySourceId = ids.get(view.sourceId) ?? view.sourceId;
        const copyId = view.hostKind === 'document' && view.id === view.sourceId && ids.has(view.sourceId) && isLinkedViewId(copySourceId)
          ? copySourceId : crypto.randomUUID();
        const originalView = JSON.parse(view.viewJson) as DbView;
        const copiedSource = plannedDatabases.get(copySourceId);
        const copiedView = copiedSource
          ? linkedViewForCurrentSchema(duplicateDashboard(originalView, view.sourceId, ids), copiedSource) : originalView;
        return { ...view, copyId, copySourceId, copyHostId: ids.get(view.hostId)!, copyViewJson: JSON.stringify({ ...copiedView, id: copyId }) };
      });
      const linkedIds = new Map(views.map(({ id, copyId }) => [id, copyId]));
      const bodies = new Map(copies.map((copy) => [copy.source.id, copy.content]));
      const rowOrders = new Map(copies.flatMap(({ documents }) => documents.map(({ sourceId, order }) => [sourceId, order] as const)));
      const descendants = subtree.map((entry) => ({
        ...entry, id: ids.get(entry.page.id)!, parentId: ids.get(entry.page.parentId!) ?? deny('A nested page lost its parent', 409),
        order: rowOrders.get(entry.page.id) ?? entry.page.order ?? 0,
        content: entry.page.type === 'database' ? bodies.get(entry.page.id)!
          : copiedRowDocument(entry.raw ?? '', blocksByPage.get(entry.page.id)!, ids, linkedIds),
      }));
      const counts = new Map([...topologyByHost].map(([id, entry]) =>
        [id, { views: entry.views.length, sources: entry.sourceIds.length }]));
      if (await commitDatabaseDuplicate(db, copies[0]!, copies.slice(1, originals.length), views, descendants,
        counts, request, actor, externalIds)) {
        const committed = await getPage(db, destination.id);
        if (committed) return c.json(committed, 201);
      }
    }
    return deny('The source database changed repeatedly. Please retry.', 409);
  } catch (error) {
    if (error instanceof DatabaseBlockConflict) return deny(error.message, 409);
    return errorResponse(c, error);
  }
});

interface DatabaseMutationResult {
  page: Page;
  data: DbData;
  rowHistory?: DbRowHistoryResult;
  deletedProperty?: Pick<DbDeletedProperty, 'id' | 'deletionId'>;
  buttonCreatedItem?: DbButtonCreatedItem;
  buttonCreatedItems?: Record<string, DbButtonCreatedItem>;
  buttonOpened?: DbButtonOpenTarget;
  buttonOpenedUrl?: string;
  buttonConfirmationMessage?: string;
}

type RecordRowHistory = Omit<Extract<DatabaseRowHistoryWrite, { type: 'record' }>, 'changed' | 'diff'>;

async function requestedRowHistory(action: DbMutation, actorId: string): Promise<RecordRowHistory | undefined> {
  if (isDatabaseViewRowOrderMutation(action)) {
    const { historyId, ...payload } = action;
    return historyId === undefined ? undefined : {
      type: 'record', id: normalizeDatabaseHistoryId(historyId), actorId, hash: await requestFingerprint(JSON.stringify(payload)),
    };
  }
  if (action?.type !== 'row.update' && action?.type !== 'row.bulkUpdate' && action?.type !== 'row.paste') return;
  if (action.historyId === undefined) return;
  const id = normalizeDatabaseHistoryId(action.historyId);
  if (action.type === 'row.paste')
    return { type: 'record', id, actorId, hash: await requestFingerprint(JSON.stringify(normalizeDatabasePaste(action))) };
  if (!action.cells || typeof action.cells !== 'object' || Array.isArray(action.cells)) deny('Invalid cells');
  const cells = Object.fromEntries(Object.keys(action.cells).sort().map((key) => [key, action.cells[key]]));
  const payload = action.type === 'row.update' ? [action.type, action.id, cells]
    : [action.type, normalizeBulkDatabaseRowIds(action.ids).sort(), action.mode ?? 'replace', cells];
  return { type: 'record', id, actorId, hash: await requestFingerprint(JSON.stringify(payload)) };
}

async function reversedRowHistory(
  c: Context<AppEnv>, databaseId: string, action: Extract<DbMutation, { type: 'row.history' }>,
): Promise<DatabaseMutationResult> {
  const id = normalizeDatabaseHistoryId(action.historyId), requestId = normalizeDatabaseHistoryId(action.requestId);
  const direction = action.direction;
  if (direction !== 'undo' && direction !== 'redo') return deny('Invalid cell history direction');
  const state = direction === 'undo' ? 'undone' : 'applied';
  const db = c.env.DB, actorId = c.get('userId');
  let generation: number | undefined;
  for (let attempt = 0; attempt < 8; attempt++) {
    const page = await allowed(c, databaseId, true);
    generation ??= page.createdAt;
    if (generation !== page.createdAt) return deny('The database changed', 409);
    const old = await stored(db, page);
    const entry = await databaseRowHistoryEntry(db, page, id);
    if (!entry || entry.actor_id !== actorId) return deny('Cell history entry not found', 404);
    const request = await databaseRowHistoryRequest(db, page, requestId);
    if (request) {
      if (request.history_id !== id || request.direction !== direction)
        return deny('This cell history request was already used', 409);
      const current = await allowed(c, databaseId, true);
      if (current.createdAt !== generation) return deny('The database changed', 409);
      const latest = await databaseRowHistoryEntry(db, current, id);
      if (!latest || latest.actor_id !== actorId) return deny('Cell history entry not found', 404);
      return { page: current, data: (await stored(db, current)).data,
        rowHistory: { id, state: latest.state, changed: !!request.changed } };
    }

    let next = old.data;
    let linkedViewWrite: LinkedViewCommit | undefined;
    let reciprocal: Map<string, ReciprocalDatabaseWrite> | undefined;
    try {
      if (entry.changed && entry.state !== state) {
        const diff = await readDatabaseRowHistoryDiff(db, page, id);
        if (diff.viewOrder?.linked) {
          const { source, link, canConfigure, destination, destinationContent } = await openLinkedView(c, diff.viewOrder.id);
          if (!canConfigure || source.id !== page.id) throw new DatabaseRowHistoryConflictError();
          const view = linkedViewForCurrentSchema(JSON.parse(link.view_json) as DbView, old.data);
          const restored = applyDatabaseRowHistory({ ...old.data, structureLock: undefined, views: [view], defaultViewId: view.id }, page.id, diff, direction, actorId);
          next = normalizeDatabase({ ...restored, structureLock: old.data.structureLock, views: old.data.views, defaultViewId: old.data.defaultViewId });
          linkedViewWrite = { id: view.id, oldViewJson: link.view_json, viewJson: JSON.stringify(restored.views[0]), destination, destinationContent, actorId };
        } else {
          next = applyDatabaseRowHistory(old.data, page.id, diff, direction, actorId);
        }
        const staged = await planDatabaseReciprocalWrites(c, [{ page, previous: old, data: next }], new Date(), false);
        const merged = staged.get(page.id)!.data;
        if (staged.size > 1 || merged !== next) {
          reciprocal = staged;
          next = merged;
          await validateDatabaseReciprocalWrites(db, actorId, staged);
        } else await validateReferences(db, actorId, page, next, old.data);
      }
    } catch (error) {
      if (error instanceof DatabaseRowHistoryConflictError || error instanceof DatabaseReciprocalRelationConflict ||
          (error instanceof HttpError && error.status === 400)) {
        if ((await getPageContent(db, page.id))?.content !== old.raw) continue;
        throw new DatabaseRowHistoryConflictError();
      }
      throw error;
    }
    const changed = next.revision !== old.data.revision;
    const rowHistory: DatabaseRowHistoryWrite = {
      type: 'transition', id, actorId, requestId, direction, sequence: entry.sequence, state, changed,
    };
    const options = { bulkActorId: actorId, rowHistory, editorId: c.get('sessionId') ? actorId : undefined,
      trackRowEdits: true, linkedViewWrite };
    const committed = reciprocal ? await commitDatabaseReciprocalWrites(c, reciprocal, page.id, options)
      : await commit(db, page, old, next, [], changed, undefined, workspaceActivityActor(c.get('user')), options);
    if (committed) return { page, data: next, rowHistory: { id, state, changed } };
  }
  return deny('The database changed repeatedly. Please retry.', 409);
}

async function validateButtonOpenPage(c: Context<AppEnv>, source: Page, destinationId: string) {
  const target = await getPage(c.env.DB, destinationId);
  if (!target || target.workspaceId !== source.workspaceId || !(await pagePermission(c.env.DB, c.get('userId'), target)))
    return deny('The button destination is unavailable', 404);
}

interface ButtonDatabaseWrite {
  page: Page;
  previous: Awaited<ReturnType<typeof stored>>;
  data: DbData;
  children: Child[];
  editedPages: Set<string>;
  pageIcon?: ButtonPageIconWrite;
}

interface ButtonFormulaRead {
  id: string;
  createdAt: number;
  updatedAt: number;
  token: string | null;
}

type ButtonVariableValue = {
  dependencies: string[];
} & ({ value: DbValue; page?: never } | { page: DbButtonPageReference; value?: never });

type ButtonVariableResolver = (name: string, onDependency?: (id: string) => void) => DbValue;

interface ButtonEvaluationContext {
  source: ButtonDatabaseWrite;
  rowId: string;
  plans: ReadonlyMap<string, ButtonDatabaseWrite>;
  reads: ButtonFormulaRead[];
  now: Date;
  resolveVariable: ButtonVariableResolver;
}

const buttonEditModes = ['replace', 'add', 'remove'] as const;
type ButtonCells = Record<DbButtonEditMode, Record<string, DbValue>>;
type ButtonCellsResolver = (edits: DbButtonEdit[], destination: DbData) => Promise<ButtonCells>;

function buttonFormulaCell(property: DbProperty, value: DbValue): DbValue {
  if (value === null) return null;
  const type = property.type;
  const compatible = type === 'multi_select' ? Array.isArray(value) && value.every((item) => typeof item === 'string')
    : type === 'number' ? typeof value === 'number'
      : type === 'checkbox' ? typeof value === 'boolean' : typeof value === 'string';
  if (!compatible) return deny(`The formula result is incompatible with ${property.name}`);
  if (type !== 'select' && type !== 'status' && type !== 'multi_select') return value;
  const option = (name: string) => {
    const match = property.options?.find((entry) => entry.name === name) ??
      property.options?.find((entry) => entry.id === name);
    return match?.id ?? deny(`The formula returned an unavailable option for ${property.name}`);
  };
  if (Array.isArray(value)) return [...new Set((value as string[]).map(option))];
  return value === '' ? null : option(value as string);
}

async function buttonFormulaSources(c: Context<AppEnv>, context: ButtonEvaluationContext) {
  const { source, plans, reads } = context;
  const data = source.data;
  const snapshots = new Map<string, ButtonFormulaRead>();
  const { related } = await loadDatabaseFormulaGraph(c, source.page, data,
    new Map(Array.from(plans, ([id, plan]) => [id, plan.data])),
    (snapshot) => snapshots.set(snapshot.id, snapshot));
  const recordRead = (id: string) => {
    const snapshot = snapshots.get(id);
    if (snapshot) {
      snapshots.delete(id);
      reads.push(snapshot);
    }
  };
  return { related, recordRead };
}

async function buttonFormulaEvaluator(c: Context<AppEnv>, context: ButtonEvaluationContext) {
  const { source, rowId, now, resolveVariable } = context;
  const trigger = source.data.rows.find(({ id }) => id === rowId)!;
  const { related, recordRead } = await buttonFormulaSources(c, context);
  return (onDependency?: (id: string) => void) => evaluateDatabaseButtonValues(source.data, related, trigger, now, (id) => {
    if (id !== source.page.id) onDependency?.(id);
    recordRead(id);
  }, (name) => resolveVariable(name, onDependency));
}

function buttonFormulaValue(evaluate: (formula: string) => DbValue, formula: string) {
  try {
    return evaluate(formula);
  } catch (error) {
    return deny(error instanceof Error ? error.message : 'The button formula could not be evaluated.');
  }
}

async function prepareButtonVariables(c: Context<AppEnv>, context: ButtonEvaluationContext, definitions: DbButtonVariable[]) {
  const makeEvaluator = definitions.some(({ formula }) => formula !== undefined)
    ? await buttonFormulaEvaluator(c, context) : undefined;
  return definitions.map(({ id, formula, page }): [string, ButtonVariableValue] => {
    if (page) return [id, { page, dependencies: [] }];
    const dependencies = new Set<string>();
    // Variables in the same action share an input snapshot. Their results are
    // made available after the whole definition action has been evaluated.
    const value = buttonFormulaValue(makeEvaluator!((id) => dependencies.add(id)), formula);
    return [id, { value, dependencies: [...dependencies] }];
  });
}

async function buttonTargetCells(
  c: Context<AppEnv>, context: ButtonEvaluationContext, edits: DbButtonEdit[], destination: DbData,
): Promise<ButtonCells> {
  const evaluate = edits.some(({ formula }) => formula !== undefined)
    ? (await buttonFormulaEvaluator(c, context))() : undefined;
  const cells: ButtonCells = { replace: {}, add: {}, remove: {} };
  for (const edit of edits) {
    const property = destination.schema.properties.find(({ id, type }) => id === edit.propertyId && type === edit.propertyType);
    if (!property) return deny('A button target property is unavailable', 409);
    if (edit.propertyType === 'person') {
      const { mode, userIds, includeActor } = edit.people;
      cells[mode][property.id] = includeActor ? [...new Set([...userIds, c.get('userId')])] : userIds;
    } else {
      cells[edit.mode ?? 'replace'][property.id] = edit.formula === undefined ? edit.value
        : buttonFormulaCell(property, buttonFormulaValue(evaluate!, edit.formula));
    }
  }
  return cells;
}

function applyButtonCells(data: DbData, ids: string[], cells: ButtonCells, actor: string) {
  for (const mode of buttonEditModes) {
    if (Object.keys(cells[mode]).length)
      data = applyDatabaseMutation(data, { type: 'row.bulkUpdate', ids, mode, cells: cells[mode] }, actor);
  }
  return data;
}

async function prepareButtonItem(
  target: ButtonDatabaseWrite, create: DbButtonCreatePage, actor: string, now: Date,
  resolveCells: ButtonCellsResolver,
): Promise<DbButtonCreatedItem> {
  const data = target.data;
  if (create.templateId && !data.templates?.some(({ id }) => id === create.templateId))
    return deny('The button template is unavailable', 409);
  const cells = await resolveCells(create.edits ?? [], data);
  const rowId = newId();
  const stamp = now.toISOString();
  const add: Extract<DbMutation, { type: 'row.add' }> = {
    type: 'row.add',
    row: { id: rowId, cells: cells.replace, createdAt: stamp, updatedAt: stamp },
    ...(create.templateId !== undefined && { templateId: create.templateId }),
  };
  const withTemplate = applyDatabaseMutation(data, add, actor);
  const next = applyButtonCells(withTemplate, [rowId], { ...cells, replace: {} }, actor);
  const row = next.rows.find(({ id }) => id === rowId)!;
  const child = await materializeTemplateRow(data, next, add, actor);
  const pageId = row.pageId ?? (row.pageId = newId());
  target.data = next;
  target.children.push(child ?? { pageId, row, content: '' });
  return { databaseId: target.page.id, rowId, pageId };
}

async function prepareButtonPageEdits(
  c: Context<AppEnv>, target: ButtonDatabaseWrite, action: DbButtonEditPages,
  planned: ReadonlyMap<string, ButtonDatabaseWrite>, now: Date, resolveCells: ButtonCellsResolver,
) {
  const { page, data } = target;
  const db = c.env.DB;
  const actor = c.get('userId');
  const archived = new Set(await databaseArchivedRowIds(db, page, data.rows));
  let candidates = data.rows.filter(({ id }) => !archived.has(id));
  if (action.selection.kind === 'filtered') {
    const filters = validateButtonPageSelection(action.selection, data.schema.properties);
    const properties = new Map(data.schema.properties.map((property) => [property.id, property]));
    const referenced = filterConditions(filters).map(({ propertyId }) => properties.get(propertyId)!);
    const requiresComputed = referenced.some(({ type }) => ['formula', 'rollup', 'relation'].includes(type));
    const view = requiresComputed
      ? await decorate(c, page, data, false, data, new Map(Array.from(planned, ([id, write]) => [id, write.data])))
      : data;
    if (referenced.some(({ id, type }) => type === 'relation' && !view.relationOptions?.[id]))
      return deny('A related database used by the button filter is unavailable', 409);
    const dateContext = { ...databaseDateFilterContextFromHeaders(c.req.raw.headers), now };
    const matches = compileFilterExpressions(filters, action.selection.mode, (row: DbRow, filter) => {
      if (view.errors?.[row.id]?.[filter.propertyId])
        return deny('A calculated value used by the button filter is unavailable', 409);
      const property = properties.get(filter.propertyId)!;
      return matchesDatabaseFilter(view, property, databaseRowValue(view, row, property), filter, dateContext);
    });
    if (!matches) return deny('A button filter needs a condition');
    candidates = candidates.filter(matches);
  }
  if (!candidates.length) return;
  const cells = await resolveCells(action.edits, data);
  const plannedChildren = new Set(target.children.map(({ pageId }) => pageId));
  const pageIds = candidates.flatMap(({ pageId }) => pageId && !plannedChildren.has(pageId) ? [pageId] : []);
  if (pageIds.length) {
    const { sql, values } = buttonEditedPagesAvailable(page, pageIds, actor);
    if (!(await db.prepare(`SELECT 1 WHERE ${sql}`).bind(...values).first()))
      return deny('Some selected pages cannot be edited', 403);
    for (const pageId of pageIds) target.editedPages.add(pageId);
  }
  target.data = applyButtonCells(data, candidates.map(({ id }) => id), cells, actor);
}

async function prepareButtonPageIcon(c: Context<AppEnv>, source: ButtonDatabaseWrite, rowId: string, value: string) {
  if (!value) return;
  const row = source.data.rows.find(({ id }) => id === rowId)!;
  if (row.pageId) {
    const { sql, values } = buttonEditedPagesAvailable(source.page, [row.pageId], c.get('userId'));
    const previous = await c.env.DB.prepare(`SELECT created_at AS createdAt,icon FROM pages_meta WHERE id=? AND ${sql}`)
      .bind(row.pageId, ...values).first<{ createdAt: number; icon: string | null }>();
    if (!previous) return deny('The pressed page cannot be edited', 403);
    if (previous.icon === value) return;
    source.editedPages.add(row.pageId);
    source.pageIcon = { rowId, pageId: row.pageId, value, previous };
    source.data = { ...source.data, revision: source.data.revision + 1 };
    return;
  }

  const pageId = newId();
  const materialized = { ...row, pageId };
  source.children.push({ pageId, row: materialized, content: '' });
  source.pageIcon = { rowId, pageId, value };
  source.data = {
    ...source.data,
    revision: source.data.revision + 1,
    rows: source.data.rows.map((entry) => entry.id === rowId ? materialized : entry),
  };
}

interface ButtonConfirmationSnapshot {
  message: string;
  dependencies: string[];
}

async function databaseButtonReceipt(
  db: D1Database, source: Page, id: string, actor: string, hash: string,
) {
  const existing = await db.prepare(`SELECT actor_id,request_hash,variables_json,open_target_json,opened_url,confirmation_json,created_items_json,
    target_id AS databaseId,row_id AS rowId,child_id AS pageId
    FROM database_button_runs WHERE source_id=? AND source_created_at=? AND request_id=?`)
    .bind(source.id, source.createdAt, id).first<{ actor_id: string; request_hash: string; variables_json: string | null;
      open_target_json: string | null; opened_url: string | null; confirmation_json: string | null; created_items_json: string | null } &
      { [Key in keyof DbButtonCreatedItem]: string | null }>();
  if (!existing) return;
  if (existing.actor_id !== actor || existing.request_hash !== hash)
    return deny('This button request was already used', 409);
  const { databaseId, rowId, pageId } = existing;
  return {
    created: databaseId && rowId && pageId ? { databaseId, rowId, pageId } : undefined,
    createdItems: existing.created_items_json ? JSON.parse(existing.created_items_json) as Record<string, DbButtonCreatedItem> : undefined,
    variables: existing.variables_json ? JSON.parse(existing.variables_json) as Record<string, ButtonVariableValue> : undefined,
    opened: existing.open_target_json ? JSON.parse(existing.open_target_json) as DbButtonOpenTarget : undefined,
    openedUrl: existing.opened_url ?? undefined,
    confirmation: existing.confirmation_json ? JSON.parse(existing.confirmation_json) as ButtonConfirmationSnapshot : undefined,
  };
}

async function restoreDatabaseButtonResult(
  c: Context<AppEnv>, source: Page, receipt: NonNullable<Awaited<ReturnType<typeof databaseButtonReceipt>>>,
) {
  const { created, createdItems, opened, confirmation } = receipt;
  if (created) await validateButtonOpenPage(c, source, created.pageId);
  for (const item of Object.values(createdItems ?? {})) await validateButtonOpenPage(c, source, item.pageId);
  if (opened?.kind === 'page') await validateButtonOpenPage(c, source, opened.pageId);
  const dependencies = confirmation?.dependencies;
  const actor = c.get('userId');
  if (dependencies?.length && !await c.env.DB.prepare(`SELECT 1 WHERE ${canReadButtonDependencies('?', '?', '?', true)}`)
    .bind(JSON.stringify(dependencies), source.workspaceId ?? null, actor, actor, actor, actor).first())
    return deny('A source used by the confirmation is no longer accessible', 403);
  return { buttonCreatedItem: created, buttonCreatedItems: createdItems, buttonOpened: opened, buttonOpenedUrl: receipt.openedUrl,
    buttonConfirmationMessage: confirmation?.message };
}

async function prepareButtonNotification(
  c: Context<AppEnv>, plan: ButtonDatabaseWrite, rowId: string, notify: NonNullable<DbButtonSettings['notify']>,
  authorName: string, ranAt: Date, resolveVariable: ButtonVariableResolver,
) {
  const { page, data } = plan;
  const row = data.rows.find(({ id }) => id === rowId)!;
  const recipients = notify.recipients;
  const includeActor = recipients.kind === 'people' && recipients.includeActor === true;
  let recipientIds: string[];
  if (recipients.kind === 'people') recipientIds = recipients.userIds;
  else {
    if (!data.schema.properties.some(({ id, type }) => id === recipients.propertyId && type === 'person'))
      return deny('The button People property is unavailable', 409);
    const values = row.cells[recipients.propertyId];
    recipientIds = Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string') : [];
  }
  if (!recipientIds.length && !includeActor) return;
  const dependencies = new Set<string>();
  try {
    return {
      recipientIds,
      includeActor,
      message: await renderDatabaseButtonMessage(c.env.DB, page, data, row, notify.message, authorName, ranAt,
        (name) => resolveVariable(name, (id) => dependencies.add(id))),
      dependencies: [...dependencies],
    };
  } catch (error) {
    return deny(error instanceof Error ? error.message : 'The notification message could not be calculated.', 400);
  }
}

async function runButtonWithEffects(
  c: Context<AppEnv>,
  databaseId: string,
  action: Extract<DbMutation, { type: 'row.runButton' }>,
): Promise<DatabaseMutationResult> {
  const db = c.env.DB;
  const actor = c.get('userId');
  const pressId = normalizeDatabaseHistoryId(action.requestId);
  const phase = action.phase;
  if (phase !== undefined && phase !== 'beforeConfirmation' && phase !== 'afterConfirmation' &&
      (typeof phase !== 'string' || !/^confirmation:(?:0|[1-9]\d?)$/.test(phase)))
    return deny('Invalid button execution phase');
  // Request IDs supplied by callers cannot contain a colon.
  const requestId = phase ? `${pressId}:${phase}` : pressId;
  const hash = await requestFingerprint(JSON.stringify([action.id, action.propertyId, action.expected]));
  const ranAt = new Date();
  for (let attempt = 0; attempt < 8; attempt++) {
    const source = await allowed(c, databaseId, true);
    const old = await stored(db, source);
    const key = [source.id, source.createdAt, requestId];
    const existing = await databaseButtonReceipt(db, source, requestId, actor, hash);
    if (existing) return { page: source, data: old.data, ...await restoreDatabaseButtonResult(c, source, existing) };

    const settings = databaseButtonForRun(old.data, action);
    if (!old.data.rows.some(({ id }) => id === action.id)) return deny('Row not found', 404);
    const execution = databaseButtonExecution(settings, phase);
    if (!execution) return deny('Invalid button execution phase', 409);
    const previousRequestId = execution.previousPhase && `${pressId}:${execution.previousPhase}`;
    const previousPhase = previousRequestId
      ? await databaseButtonReceipt(db, source, previousRequestId, actor, hash)
      : undefined;
    if (previousRequestId && !previousPhase)
      return deny('Run the steps before confirmation first', 409);
    if (!previousPhase?.variables && execution.previousSteps?.some((step) => step.startsWith('variables:'))) {
      // A successful concurrent continuation may have released the captured values.
      const finished = await databaseButtonReceipt(db, source, requestId, actor, hash);
      if (!finished) return deny('The captured button variables are unavailable', 409);
      return { page: source, data: (await stored(db, source)).data, ...await restoreDatabaseButtonResult(c, source, finished) };
    }
    const creationSteps = databaseButtonCreations(settings);
    const openingSteps = databaseButtonOpenings(settings);
    const rowEditSteps = databaseButtonRowEdits(settings);
    const sourceWrite: ButtonDatabaseWrite = {
      page: source, previous: old, data: old.data, children: [], editedPages: new Set(),
    };
    const plans = new Map([[source.id, sourceWrite]]);
    const loadTarget = async (id: string | null): Promise<ButtonDatabaseWrite> => {
      const targetId = id ?? source.id;
      const existing = plans.get(targetId);
      if (existing) return existing;
      const page = await allowed(c, targetId, true);
      if (page.workspaceId !== source.workspaceId) return deny('The target database is unavailable', 404);
      const previous = await stored(db, page);
      const target = { page, previous, data: previous.data, children: [], editedPages: new Set<string>() };
      plans.set(targetId, target);
      return target;
    };
    const reads: ButtonFormulaRead[] = [];
    const usedDependencies = new Set<string>();
    const variables = new Map(Object.entries(previousPhase?.variables ?? {}));
    const definitionIds = new Map((settings.variables ?? []).flat().flatMap(({ id, name }) => [[id, id], [name, id]]));
    const resolveVariable: ButtonVariableResolver = (name, onDependency) => {
      const id = definitionIds.get(name);
      const variable = id && variables.get(id);
      if (!variable || variable.page) return deny('This button formula variable is unavailable', 409);
      for (const dependency of variable.dependencies) {
        usedDependencies.add(dependency);
        onDependency?.(dependency);
      }
      return variable.value;
    };
    const evaluation = { source: sourceWrite, rowId: action.id, plans, reads, now: ranAt, resolveVariable };
    const resolveCells: ButtonCellsResolver = (edits, destination) => buttonTargetCells(c, evaluation, edits, destination);
    const activity = workspaceActivityActor(c.get('user'));
    let created = previousPhase?.created;
    const previousItems = new Map(Object.entries(previousPhase?.createdItems ?? {}));
    const createdItems = new Map(previousItems);
    const mirroredPages = new Map<string, Page>();
    let opened: DbButtonOpenTarget | undefined;
    let openedUrl: string | undefined;
    let notice: Awaited<ReturnType<typeof prepareButtonNotification>>;
    for (const step of execution.steps) {
      const creation = creationSteps.get(step);
      const destination = openingSteps.get(step);
      const edits = rowEditSteps.get(step);
      const previousStep = (creation || edits || step.startsWith('editPages:')) &&
        new Map([...plans].map(([id, plan]) => [id, plan.data]));
      if (creation) {
        const item = await prepareButtonItem(await loadTarget(creation.databaseId), creation, actor, ranAt, resolveCells);
        if (creation.id === undefined) created = item;
        else createdItems.set(creation.id, item);
      } else if (edits) {
        const data = sourceWrite.data;
        sourceWrite.data = applyButtonCells(data, [action.id], await resolveCells(edits, data), actor);
      } else if (step === 'pageIcon') {
        await prepareButtonPageIcon(c, sourceWrite, action.id, settings.pageIcon!);
      } else if (step === 'notify') {
        notice = await prepareButtonNotification(c, sourceWrite, action.id, settings.notify!, activity.authorName, ranAt, resolveVariable);
      } else if (destination) {
        let target: DbButtonOpenTarget;
        if (destination.kind === 'variable') {
          const reference = variables.get(destination.variableId)?.page;
          if (!reference) return deny('This button page variable is unavailable', 409);
          target = reference.kind === 'page' && destination.mode === 'page' ? reference : { ...reference, mode: destination.mode };
        } else target = destination;
        if (target.kind === 'page') await validateButtonOpenPage(c, source, target.pageId);
        if (target.kind === 'url') openedUrl = target.url;
        if (target.kind === 'created') {
          const item = target.creationId === undefined ? created : createdItems.get(target.creationId);
          if (!item) return deny('Add the page before opening it', 409);
          const previous = target.creationId === undefined ? previousPhase?.created : previousItems.get(target.creationId);
          if (previous) await validateButtonOpenPage(c, source, previous.pageId);
        }
        opened = target;
      } else if (step.startsWith('variables:')) {
        const definitions = settings.variables?.[Number(step.slice('variables:'.length))];
        if (!definitions) return deny('Button action is missing', 409);
        for (const [id, value] of await prepareButtonVariables(c, evaluation, definitions)) variables.set(id, value);
      } else if (step.startsWith('editPages:')) {
        const edit = settings.editPages?.[Number(step.slice('editPages:'.length))];
        if (!edit) return deny('Button action is missing', 409);
        await prepareButtonPageEdits(c, await loadTarget(edit.databaseId), edit, plans, ranAt, resolveCells);
      }
      if (previousStep) {
        // Later steps read staged back-links, while their transaction still checks the original stored snapshots.
        const seeds = [...plans].map(([id, plan]) => ({ ...plan,
          previous: { ...plan.previous, data: previousStep.get(id) ?? plan.previous.data },
        }));
        const mirrored = await planDatabaseReciprocalWrites(c, seeds, ranAt);
        for (const [id, plan] of mirrored) {
          const staged = plans.get(id);
          if (staged?.data === plan.data) continue;
          mirroredPages.set(id, plan.page);
          if (staged) staged.data = plan.data;
          else plans.set(id, { ...plan, children: [], editedPages: new Set() });
        }
      }
    }
    let confirmation: ButtonConfirmationSnapshot | undefined;
    const confirmationMessage = execution.confirmation?.message;
    if (Array.isArray(confirmationMessage)) {
      const dependencies = new Set<string>();
      const registerDependency = (id: string) => {
        if (id === source.id) return;
        dependencies.add(id);
        usedDependencies.add(id);
      };
      const { related, recordRead } = await buttonFormulaSources(c, evaluation);
      const row = sourceWrite.data.rows.find(({ id }) => id === action.id)!;
      try {
        const message = await renderDatabaseButtonMessage(db, source, sourceWrite.data, row, confirmationMessage,
          activity.authorName, ranAt, (name) => resolveVariable(name, registerDependency), {
            limit: MAX_BUTTON_CONFIRMATION_LENGTH,
            related,
            onReference: (id) => { recordRead(id); registerDependency(id); },
          });
        confirmation = { message, dependencies: [...dependencies] };
      } catch (error) {
        return deny(error instanceof Error ? error.message : 'The confirmation message could not be calculated.', 400);
      }
    }

    // For sources also being written, their compare-and-swap verifies the read.
    if (reads.some(({ id, createdAt, updatedAt, token }) => {
      const write = plans.get(id);
      return write && (write.page.createdAt !== createdAt || write.previous.content.updatedAt !== updatedAt ||
        write.previous.token !== token);
    })) continue;
    const resumedValues = execution.confirmation && variables.size
      ? JSON.stringify(Object.fromEntries(variables)) : null;
    if (resumedValues && new TextEncoder().encode(resumedValues).byteLength > 256 * 1024)
      return deny('The button variable values are too large to continue after confirmation');
    const dependencyArgs = usedDependencies.size
      ? [JSON.stringify([...usedDependencies]), source.workspaceId ?? null, actor, actor, actor, actor] : [];
    const allowedDependencies = dependencyArgs.length ? canReadButtonDependencies('?', '?', '?', true) : '';
    if (allowedDependencies && !(await db.prepare(`SELECT 1 WHERE ${allowedDependencies}`).bind(...dependencyArgs).first()))
      return deny('A source used by a button variable is no longer accessible', 403);
    const externalReads = reads.filter(({ id }) => !plans.has(id));
    const writes = [];
    const plannedData = mirroredPages.size ? new Map([...plans].map(([id, plan]) => [id, plan.data])) : undefined;
    for (const plan of plans.values()) {
      const changed = plan.data.revision !== plan.previous.data.revision;
      let children = plan.children;
      if (changed) {
        const newPageIds = new Set(children.map(({ pageId }) => pageId));
        const rows = plan.data.rows.map((row) => newPageIds.has(row.pageId ?? '') ? { ...row, pageId: undefined } : row);
        await validateReferences(db, actor, plan.page, plan.data, plan.previous.data, rows, plannedData);
        children = children.map((child) => {
          const row = plan.data.rows.find(({ id }) => id === child.row.id)!;
          return { ...child, row, title: rowTitle(plan.data, row) };
        });
      }
      const write = await prepareDatabaseCommit(db, plan.page, plan.previous, plan.data, children,
        changed, undefined, activity, {
          bulkActorId: actor, editorId: actor, trackRowEdits: true, buttonEditedPages: [...plan.editedPages],
          buttonPageIcon: plan.pageIcon,
        });
      writes.push({ ...write, id: plan.page.id });
    }
    const tokenExists = "EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)";
    const readsUnchanged = externalReads.length ? `AND NOT EXISTS (
      SELECT 1 FROM json_each(?) snapshot
      LEFT JOIN pages_meta related_page ON related_page.id=snapshot.value ->> 'id'
      LEFT JOIN page_content related_content ON related_content.page_id=related_page.id AND related_content.type='database'
      WHERE related_page.id IS NULL OR related_content.page_id IS NULL OR related_page.workspace_id IS NOT ?
        OR related_page.created_at IS NOT (snapshot.value ->> 'createdAt')
        OR related_content.updated_at IS NOT (snapshot.value ->> 'updatedAt')
        OR related_content.content ->> '_commit' IS NOT (snapshot.value ->> 'token')
        OR related_page.type<>'database' OR NULLIF(related_page.wrapped_key,'') IS NOT NULL
        OR COALESCE((${pagePermissionRankQuery(true, 'related_page.id')}),0)<1
    )` : '';
    const reciprocalGuards = [...mirroredPages.values()].map((page) => databaseRelationWriteGuard(page, actor));
    // Publishing the receipt requires every write. A failed compare-and-swap
    // trips the NOT NULL constraint and rolls the entire D1 batch back.
    const additionalItems = createdItems.size ? Object.fromEntries(createdItems) : undefined;
    const additionalUrl = opened?.kind === 'url' ? undefined : openedUrl;
    const receipt = db.prepare(`INSERT INTO database_button_runs
      (source_id,source_created_at,request_id,actor_id,request_hash,target_id,row_id,child_id,variables_json,open_target_json,confirmation_json,created_items_json,opened_url)
      VALUES (?,?,?,?,CASE WHEN ${writes.map(() => tokenExists).join(' AND ')} ${readsUnchanged}
        ${allowedDependencies ? `AND ${allowedDependencies}` : ''}
        ${reciprocalGuards.map(({ sql }) => `AND ${sql}`).join(' ')} THEN ? END,?,?,?,?,?,?,?,?)`)
      .bind(...key, actor, ...writes.flatMap(({ id, token }) => [id, token]),
        ...(externalReads.length ? [JSON.stringify(externalReads), source.workspaceId ?? null, actor, actor, actor, actor] : []),
        ...dependencyArgs, ...reciprocalGuards.flatMap(({ values }) => values),
        hash, created?.databaseId ?? null, created?.rowId ?? null, created?.pageId ?? null,
        resumedValues, opened ? JSON.stringify(opened) : null, confirmation ? JSON.stringify(confirmation) : null,
        additionalItems ? JSON.stringify(additionalItems) : null, additionalUrl ?? null);
    const notifications = notice ? [recordButtonNotifications(db, {
      pageId: source.id, generation: source.createdAt, requestId, rowId: action.id,
      actorName: activity.authorName, ...notice, createdAt: ranAt.getTime(),
    })] : [];
    const releaseSnapshot = previousRequestId && (previousPhase?.variables || previousPhase?.confirmation) ? [
      db.prepare(`UPDATE database_button_runs SET variables_json=NULL,confirmation_json=NULL
        WHERE source_id=? AND source_created_at=? AND request_id=? AND actor_id=?`)
        .bind(source.id, source.createdAt, previousRequestId, actor),
    ] : [];
    try {
      await db.batch([...writes.flatMap(({ statements }) => statements), receipt, ...notifications, ...releaseSnapshot]);
    } catch (error) {
      if (error instanceof Error && /(?:NOT NULL constraint failed: database_button_runs\.request_hash|UNIQUE constraint failed: database_button_runs\.source_id)/.test(error.message))
        continue;
      throw error;
    }
    return { page: source, data: sourceWrite.data, buttonCreatedItem: created, buttonCreatedItems: additionalItems, buttonOpened: opened,
      buttonOpenedUrl: additionalUrl,
      buttonConfirmationMessage: confirmation?.message };
  }
  return deny('The database changed repeatedly. Please retry.', 409);
}

async function requiredFormOwner(c: Context<AppEnv>, page: Page, before: DbData, after: DbData) {
  const original = new Map(before.views.filter(({ type }) => type === 'form').map((view) => [view.id, view]));
  const changesAudience = after.views.some((view) => view.type === 'form' &&
    (!original.has(view.id) || original.get(view.id)?.form?.workspaceResponses !== view.form?.workspaceResponses));
  if (!changesAudience) return;
  const actor = c.get('userId');
  if (await pagePermission(c.env.DB, actor, page, false) !== 'full')
    return deny('Full database access is required to create forms or change their sharing', 403);
  return actor;
}

function findDatabaseReciprocalProperty(
  sourceId: string, targetId: string, property: DbProperty, target: DbData,
) {
  const id = property.relation?.inversePropertyId;
  if (!id) return;
  const opposite = target.schema.properties.find((field) => field.id === id);
  if (!opposite || opposite.relation?.databaseId !== sourceId || opposite.relation.inversePropertyId !== property.id ||
      (sourceId === targetId && id === property.id))
    return deny('The paired relation changed. Reopen its settings.', 409);
  return opposite;
}

async function deleteDatabaseReciprocalProperty(
  c: Context<AppEnv>, sourceId: string, initial: Page, property: DbProperty,
): Promise<DatabaseMutationResult> {
  const db = c.env.DB, actorId = c.get('userId');
  const targetId = property.relation!.databaseId;
  const inverseId = property.relation!.inversePropertyId!;
  const deletionId = crypto.randomUUID(), inverseDeletionId = crypto.randomUUID();
  let targetGeneration: number | undefined;
  for (let attempt = 0; attempt < 8; attempt++) {
    const source = await allowed(c, sourceId, true);
    await editableReciprocalDatabase(c, source, source.id);
    if (source.createdAt !== initial.createdAt) return deny('The source database changed', 409);
    const previous = await stored(db, source);
    const original = previous.data.schema.properties.find(({ id }) => id === property.id);
    if (!original) return { page: source, data: previous.data };
    if (original.relation?.databaseId !== targetId || original.relation.inversePropertyId !== inverseId)
      return deny('The paired relation changed. Reopen its settings.', 409);
    const target = await editableReciprocalDatabase(c, source, targetId);
    targetGeneration ??= target.createdAt;
    if (target.createdAt !== targetGeneration) return deny('The related database changed', 409);
    const sameDatabase = source.id === target.id;
    const other = sameDatabase ? previous : await stored(db, target);
    const inverse = findDatabaseReciprocalProperty(source.id, target.id, original, other.data)!;
    const applyDelete = (data: DbData, propertyId: string) =>
      applyDatabaseMutation(data, { type: 'property.delete', id: propertyId }, actorId);
    const sourceDeleted = applyDelete(previous.data, property.id);
    const targetDeleted = applyDelete(sameDatabase ? sourceDeleted : other.data, inverse.id);
    const data = sameDatabase ? { ...targetDeleted, revision: sourceDeleted.revision } : sourceDeleted;
    const propertyArchives = new Map([[property.id, {
      deletionId, reciprocalArchive: { databaseCreatedAt: target.createdAt, deletionId: inverseDeletionId },
    }]]);
    const inverseArchive = {
      deletionId: inverseDeletionId, reciprocalArchive: { databaseCreatedAt: source.createdAt, deletionId },
    };
    if (sameDatabase) propertyArchives.set(inverse.id, inverseArchive);
    const plans = new Map<string, ReciprocalDatabaseWrite>([[source.id, { page: source, previous, data, propertyArchives }]]);
    if (!sameDatabase) plans.set(target.id, { page: target, previous: other, data: targetDeleted,
      propertyArchives: new Map([[inverse.id, inverseArchive]]) });
    await validateDatabaseReciprocalWrites(db, actorId, plans);
    if (await commitDatabaseReciprocalWrites(c, plans, source.id, { reciprocalSchemaWrite: true, editorId: actorId }))
      return { page: source, data, deletedProperty: { id: property.id, deletionId } };
  }
  return deny('The databases changed repeatedly. Please retry.', 409);
}

type LinkedReciprocalPlacement = {
  id: string;
  viewRevision: string;
  anchorId: string | null;
  side: 'left' | 'right';
};

async function configureDatabaseReciprocalRelation(
  c: Context<AppEnv>, sourceId: string, action: Extract<DbMutation, { type: 'property.relationInverse' | 'property.add' }>,
  placement?: LinkedReciprocalPlacement,
): Promise<DatabaseMutationResult & { viewRevision?: string }> {
  const db = c.env.DB, actorId = c.get('userId');
  const adding = action.type === 'property.add';
  const propertyId = normalizeDatabaseHistoryId(adding ? action.property?.id : action.id);
  const targetId = normalizeDatabaseHistoryId(adding ? action.property?.relation?.databaseId : action.databaseId);
  const name = typeof action.inverseName === 'string' ? action.inverseName.trim() : action.inverseName;
  if (adding && (action.property?.type !== 'relation' || action.property.relation?.inversePropertyId || name === null))
    return deny('Choose a relation property to configure as two-way');
  if (name !== null && (typeof name !== 'string' || !name || name.length > MAX_DATABASE_PROPERTY_NAME_LENGTH))
    return deny('Enter a name for the two-way relation');
  const inverseId = crypto.randomUUID();
  let generation: number | undefined;
  let targetGeneration: number | undefined;
  for (let attempt = 0; attempt < 8; attempt++) {
    const source = await allowed(c, sourceId, true);
    await editableReciprocalDatabase(c, source, source.id);
    generation ??= source.createdAt;
    if (source.createdAt !== generation) return deny('The source database changed', 409);
    const previous = await stored(db, source);
    const original = previous.data.schema.properties.find(({ id }) => id === propertyId);
    const linked = placement && await openLinkedView(c, placement.id);
    const view = linked && linkedViewForCurrentSchema(JSON.parse(linked.link.view_json) as DbView, previous.data);
    const viewRevision = linked && await requestFingerprint(linked.link.view_json);
    if (linked && !linked.canConfigure) return deny('Destination document is read-only', 403);
    if (linked && (linked.source.id !== source.id || view?.type !== 'table'))
      return deny('This operation requires a linked table', 409);
    if (placement && view && viewRevision !== placement.viewRevision) {
      const index = view.propertyOrder.indexOf(propertyId);
      const anchor = placement.anchorId === null ? -1 : view.propertyOrder.indexOf(placement.anchorId);
      const expected = placement.anchorId === null ? view.propertyOrder.length - 1
        : anchor + (placement.side === 'right' ? 1 : -1);
      if (!original || index < 0 || (placement.anchorId !== null && anchor < 0) || index !== expected ||
          !JSON.parse(linked!.link.view_json).propertyOrder?.includes(propertyId) || view.hiddenProperties.includes(propertyId))
        return deny('The linked table changed. Reload before editing its properties.', 409);
    }
    if ((!adding || original) && original?.relation?.databaseId !== targetId)
      return deny('The relation target changed. Reopen its settings.', 409);

    const target = await editableReciprocalDatabase(c, source, targetId);
    targetGeneration ??= target.createdAt;
    if (target.createdAt !== targetGeneration) return deny('The related database changed', 409);
    const sameDatabase = source.id === target.id;
    const other = sameDatabase ? previous : await stored(db, target);
    if (structureLockedFor(previous.data, actorId) || structureLockedFor(other.data, actorId))
      throw new DatabaseStructureLockedError();

    const existingInverse = original && findDatabaseReciprocalProperty(source.id, target.id, original, other.data);
    const existingId = existingInverse?.id;
    if (adding && original && (!existingInverse || existingInverse.name !== name ||
        !equal(original, { ...action.property, relation: { ...action.property.relation, inversePropertyId: existingId } })))
      return deny('The relation property already exists with a different definition', 409);
    let nextSource = previous.data;
    let linkedViewWrite: LinkedViewCommit | undefined;
    if (adding && !original) {
      if (linked && view && placement) {
        const applied = applyDatabaseMutation({ ...previous.data, views: [view], defaultViewId: view.id }, {
          ...action, ...(placement.anchorId !== null && {
            placement: { viewId: view.id, anchorId: placement.anchorId, side: placement.side },
          }),
        }, actorId);
        nextSource = normalizeDatabase({ ...applied, views: previous.data.views, defaultViewId: previous.data.defaultViewId });
        linkedViewWrite = { id: placement.id, oldViewJson: linked.link.view_json, viewJson: JSON.stringify(applied.views[0]),
          destination: linked.destination, destinationContent: linked.destinationContent, actorId };
      } else nextSource = applyDatabaseMutation(previous.data, action, actorId);
    }
    if (!adding && action.patch !== undefined) nextSource = applyDatabaseMutation(previous.data,
      { type: 'property.update', id: propertyId, patch: action.patch }, actorId);
    if (!reciprocalRelationSchemaUnchanged(previous.data, nextSource))
      return deny('The relation target and pair cannot change through its property settings', 409);
    const current = nextSource.schema.properties.find(({ id }) => id === propertyId);
    if (current?.relation?.databaseId !== targetId) return deny('The relation target cannot change during this edit', 409);
    if ((name === null && !existingId || existingInverse && existingInverse.name === name) && nextSource === previous.data)
      return { page: source, data: previous.data, viewRevision };

    let nextTarget = sameDatabase ? nextSource : other.data;
    const changeInverse = (data: DbData, id: string, opposite: string | undefined) => ({
      ...data,
      schema: { properties: data.schema.properties.map((property) => {
        if (property.id !== id || !property.relation) return property;
        const { inversePropertyId: _old, ...relation } = property.relation;
        return { ...property, relation: { ...relation, ...(opposite && { inversePropertyId: opposite }) } };
      }) },
    });
    if (name === null) {
      if (existingId) {
        nextSource = changeInverse(nextSource, propertyId, undefined);
        nextTarget = changeInverse(sameDatabase ? nextSource : nextTarget, existingId, undefined);
      }
    } else if (existingId) {
      nextTarget = applyDatabaseMutation(nextTarget,
        { type: 'property.update', id: existingId, patch: { name } }, actorId);
    } else {
      nextSource = changeInverse(nextSource, propertyId, inverseId);
      nextTarget = applyDatabaseMutation(sameDatabase ? nextSource : nextTarget,
        { type: 'property.add', property: { id: inverseId, type: 'relation', name, relation: { databaseId: source.id } } }, actorId);
      nextTarget = changeInverse(nextTarget, inverseId, propertyId);
      const assignments = new Map<string, string[]>();
      for (const row of nextSource.rows) {
        const selected = row.cells[propertyId];
        if (Array.isArray(selected)) for (const id of selected) if (typeof id === 'string') {
          const incoming = assignments.get(id);
          if (incoming) incoming.push(row.id);
          else assignments.set(id, [row.id]);
        }
      }
      const stamp = new Date().toISOString();
      nextTarget = { ...nextTarget, rows: nextTarget.rows.map((row) => {
        const incoming = assignments.get(row.id);
        return incoming ? { ...row, updatedAt: stamp, updatedBy: actorId, cells: { ...row.cells, [inverseId]: incoming } } : row;
      }) };
    }

    const sourceData = normalizeDatabase({ ...(sameDatabase ? nextTarget : nextSource), revision: previous.data.revision + 1 });
    const targetData = sameDatabase ? sourceData : normalizeDatabase({ ...nextTarget,
      revision: nextTarget === other.data ? other.data.revision : other.data.revision + 1 });
    const plans = new Map([[source.id, { page: source, previous, data: sourceData }]]);
    if (!sameDatabase) plans.set(target.id, { page: target, previous: other, data: targetData });
    await validateDatabaseReciprocalWrites(db, actorId, plans);
    if (await commitDatabaseReciprocalWrites(c, plans, source.id, {
      reciprocalSchemaWrite: true, bulkActorId: actorId, editorId: actorId, trackRowEdits: true, linkedViewWrite,
    })) return { page: source, data: sourceData, viewRevision: linkedViewWrite ? await requestFingerprint(linkedViewWrite.viewJson) : viewRevision };
  }
  return deny('The databases changed repeatedly. Please retry.', 409);
}

async function mutate(c: Context<AppEnv>, action: DbMutation, databaseId = c.req.param('id')!): Promise<DatabaseMutationResult> {
  if (action?.type === 'property.relationInverse' || (action?.type === 'property.add' && action.inverseName !== undefined))
    return configureDatabaseReciprocalRelation(c, databaseId, action);
  const special = action?.type === 'row.history' || (action?.type === 'row.runButton' &&
    (action.phase !== undefined || databaseButtonUsesSequence(action.expected)));
  if (special) {
    const page = await allowed(c, databaseId, true);
    if (await databasePrimarySourceRetired(c.env.DB, page)) return deny('Choose an active data source', 409);
    if (action.type === 'row.history') return reversedRowHistory(c, databaseId, action);
    if (action.type === 'row.runButton') return runButtonWithEffects(c, databaseId, action);
  }
  let bulkDeleteReceipt: string | undefined;
  let pasteReceipt: DatabaseCommitOptions['pasteReceipt'];
  let pasteDatabaseGeneration: number | undefined;
  let historyIntent: RecordRowHistory | undefined;
  let historyGeneration: number | undefined;
  for (let attempt = 0; attempt < 8; attempt++) {
    const page = await allowed(c, databaseId, true);
    const actorId = c.get('userId');
    const old = await stored(c.env.DB, page);
    if (action?.type !== 'database.lock' && await databasePrimarySourceRetired(c.env.DB, page))
      return deny('Choose an active data source', 409);
    if (action?.type === 'property.delete') {
      const property = old.data.schema.properties.find(({ id }) => id === action.id);
      if (property?.relation?.inversePropertyId) return deleteDatabaseReciprocalProperty(c, databaseId, page, property);
    }
    historyIntent ??= await requestedRowHistory(action, actorId);
    if (historyIntent) {
      historyGeneration ??= page.createdAt;
      if (page.createdAt !== historyGeneration) return deny('The database changed', 409);
      const existing = await databaseRowHistoryEntry(c.env.DB, page, historyIntent.id);
      if (existing) {
        if (existing.actor_id !== actorId || existing.action_hash !== historyIntent.hash)
          return deny('This cell history entry was already used', 409);
        const current = await allowed(c, databaseId, true);
        if (current.createdAt !== historyGeneration) return deny('The database changed', 409);
        return { page: current, data: (await stored(c.env.DB, current)).data,
          rowHistory: { id: historyIntent.id, state: existing.state, changed: !!existing.changed } };
      }
    }
    if (action?.type === 'row.paste') {
      if (!pasteReceipt) {
        const payload = normalizeDatabasePaste(action);
        pasteReceipt = { id: payload.requestId, hash: historyIntent?.hash ?? await requestFingerprint(JSON.stringify(payload)), actorId };
        pasteDatabaseGeneration = page.createdAt;
      }
      if (page.createdAt !== pasteDatabaseGeneration) return deny('The database changed. Try pasting again.', 409);
      const existing = await c.env.DB.prepare(`SELECT actor_id,request_hash FROM database_paste_receipts
        WHERE page_id=? AND page_created_at=? AND request_id=?`).bind(page.id, page.createdAt, pasteReceipt.id)
        .first<{ actor_id: string; request_hash: string }>();
      if (existing) {
        if (existing.actor_id !== actorId || existing.request_hash !== pasteReceipt.hash)
          return deny('This paste request was already used', 409);
        // Both receipts commit together. The matching paste may have landed
        // after this attempt checked the history entry.
        if (historyIntent) continue;
        const current = await allowed(c, databaseId, true);
        if (current.createdAt !== pasteDatabaseGeneration) return deny('The database changed. Try pasting again.', 409);
        return { page: current, data: (await stored(c.env.DB, current)).data };
      }
    }
    if (action?.type === 'row.bulkDelete') {
      const ids = normalizeBulkDatabaseRowIds(action.ids).sort();
      bulkDeleteReceipt ??= await requestFingerprint(JSON.stringify([actorId, ids]));
      const presentIds = new Set(old.data.rows.map(({ id }) => id));
      const presentCount = ids.filter((rowId) => presentIds.has(rowId)).length;
      if (presentCount < ids.length) {
        if (!presentCount && await c.env.DB.prepare(`SELECT 1 FROM trash_meta
          WHERE page_meta_json ->> '_databaseId'=? AND page_meta_json ->> '_databaseCreatedAt'=?
            AND page_meta_json ->> '_databaseBulkDelete'=? LIMIT 1`)
          .bind(page.id, page.createdAt, bulkDeleteReceipt).first()) return { page, data: old.data };
        return deny('A selected row is no longer available', 409);
      }
    }
    if (action?.type === 'row.add' && action.row?.id) {
      if (action.row.pageId !== undefined || action.row.templateRequestHash !== undefined)
        deny('Row pages are assigned by the server');
      const existing = old.data.rows.find((row) => row.id === action.row.id);
      if (existing?.templateRequestHash) {
        if (existing.templateRequestHash === await templateCreationReceipt(action, actorId))
          return { page, data: old.data };
        return deny('Row already exists', 409);
      }
    }
    const history = await readFormPropertyHistory(c.env.DB, page, action);
    const now = new Date();
    const requested = applyDatabaseMutation(old.data, action, actorId, now, history);
    const reciprocal = await planDatabaseReciprocalWrites(c, [{ page, previous: old, data: requested }], now);
    const next = reciprocal.get(page.id)!.data;
    const pairChanged = reciprocal.size > 1 || next !== requested;
    if (action.type === 'row.runButton') {
      const destination = old.data.schema.properties.find(({ id }) => id === action.propertyId)?.button?.open;
      if (destination?.kind === 'page') await validateButtonOpenPage(c, page, destination.pageId);
    }
    const changed = next.revision !== old.data.revision;
    if (!changed && !pasteReceipt && !historyIntent) return { page, data: old.data };
    const formOwnerActor = changed && action.type.startsWith('view.') ? await requiredFormOwner(c, page, old.data, next) : undefined;
    const formCopy = formOwnerActor && action.type === 'view.duplicate'
      ? { sourceViewId: action.id, targetViewId: action.newId, actorId: formOwnerActor } : undefined;
    if (changed) {
      if (pairChanged) await validateDatabaseReciprocalWrites(c.env.DB, actorId, reciprocal);
      else await validateReferences(c.env.DB, actorId, page, next, old.data);
    }
    const children: Child[] = [];
    if (action.type === 'row.add') {
      const child = await materializeTemplateRow(old.data, next, action, actorId);
      if (child) children.push(child);
    }
    if (action.type === 'row.duplicate') {
      const source = old.data.rows.find((row) => row.id === action.id)!;
      const nextRows = new Map(next.rows.map((row) => [row.id, row]));
      for (const { row: original, copyId } of databaseRowCopies(old.data, source, action.newId)) {
        if (!original.pageId) continue;
        const child = await getPage(c.env.DB, original.pageId);
        if (
          !child ||
          child.parentId !== page.id ||
          child.workspaceId !== page.workspaceId ||
          child.type !== 'doc' ||
          child.wrappedKey ||
          !(await pagePermission(c.env.DB, c.get('userId'), child))
        )
          deny('Row page is not available', 409);
        const row = nextRows.get(copyId)!;
        row.pageId = newId();
        children.push({
          pageId: row.pageId,
          row,
          content: (await getPageContent(c.env.DB, original.pageId))?.content ?? '',
        });
      }
    }
    if (action.type === 'row.bulkDuplicate') {
      const copies = [...databaseBulkRowCopyGroups(old.data, action.rows).values()].flat();
      const nextRows = new Map(next.rows.map((row) => [row.id, row]));
      for (const { row: original, copyId } of copies) {
        if (!original.pageId) continue;
        const row = nextRows.get(copyId)!;
        row.pageId = newId();
        children.push({ pageId: row.pageId, row, content: '', sourcePageId: original.pageId });
      }
    }
    const boardMove = action.type === 'view.row.boardMove';
    const movedRows = boardMove || action.type === 'view.row.groupMove' || action.type === 'view.row.parentMove';
    const isBulk = action.type === 'row.bulkUpdate' || action.type === 'row.bulkDelete' ||
      action.type === 'row.bulkDuplicate' || action.type === 'row.paste' || movedRows;
    const trackRowEdits = movedRows || (action.type.startsWith('row.') && action.type !== 'row.move' &&
      action.type !== 'row.delete' && action.type !== 'row.bulkDelete');
    let rowHistory: DatabaseCommitOptions['rowHistory'];
    if (historyIntent) {
      if (isDatabaseViewRowOrderMutation(action)) {
        const previous = old.data.views.find(({ id }) => id === action.id);
        const view = next.views.find(({ id }) => id === action.id);
        const type = boardMove ? 'board' : 'table';
        if (previous?.type !== type || view?.type !== type) return deny(boardMove ? 'Board view required' : 'Table view required');
        const parentDiff = action.type === 'view.row.parentMove' && databaseRowParentHistoryDiff(old.data, next);
        const diff = boardMove ? databaseBoardMoveHistoryDiff(old.data, next, previous, view)
          : parentDiff || databaseViewOrderHistoryDiff(previous, view);
        rowHistory = { ...historyIntent, changed: !!(diff.edits.length || diff.parents?.length || diff.viewOrder), diff };
      } else {
        rowHistory = { ...historyIntent, changed, ...(changed && { diff: databaseRowHistoryDiff(old.data, next) }) };
      }
    }
    const options = { bulkActorId: isBulk || rowHistory || pairChanged ? actorId : undefined,
      bulkDeleteReceipt, pasteReceipt, rowHistory, editorId: c.get('sessionId') ? actorId : undefined, trackRowEdits, formOwnerActor, formCopy,
      formPropertyHistory: snapshotFormPropertyChanges(old.data, next, action) };
    const committed = pairChanged ? await commitDatabaseReciprocalWrites(c, reciprocal, page.id, options, children)
      : await commit(c.env.DB, page, old, next, children, changed, undefined, workspaceActivityActor(c.get('user')), options);
    if (committed)
      return { page, data: next, ...(rowHistory && { rowHistory: { id: rowHistory.id, state: 'applied', changed: rowHistory.changed } }) };
  }
  return deny('The database changed repeatedly. Please retry.', 409);
}
async function linkedRowPage(
  c: Context<AppEnv>,
  page: Page,
): Promise<{ databaseId: string; rowId: string } | null> {
  if (!page.parentId || page.type !== 'doc') return null;
  const parent = await getPage(c.env.DB, page.parentId);
  if (!parent || parent.type !== 'database') return null;
  const content = await getPageContent(c.env.DB, parent.id);
  if (!content || parent.wrappedKey) return deny('The parent database is not available', 409);
  let data: DbData;
  try {
    data = normalizeDatabase(JSON.parse(content.content));
  } catch {
    return deny('The parent database is invalid. Restore it before changing its pages.', 409);
  }
  const row = data.rows.find((row) => row.pageId === page.id);
  return row ? { databaseId: parent.id, rowId: row.id } : null;
}

const formUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const formNotAvailable = () => deny('Form is not available', 404);
const formAudience = (view: DbView, share?: DatabaseFormSharingRow | null): DbFormAudience =>
  share?.audience ?? (view.form?.workspaceResponses ? 'workspace' : 'closed');

async function storedForm(db: D1Database, page: Page, viewId: string) {
  const old = await stored(db, page, false);
  const view = old.data.views.find(({ id, type }) => id === viewId && type === 'form');
  if (!view) return formNotAvailable();
  return { page, old, view };
}

type FormRequest = { databaseId: string; viewId: string; actorId: string } | { token: string };

function formAppearancePath(request: FormRequest) {
  return 'token' in request ? `/api/form-responses/${encodeURIComponent(request.token)}/appearance`
    : `/api/database/${encodeURIComponent(request.databaseId)}/forms/${encodeURIComponent(request.viewId)}/appearance`;
}

async function formResponseRowId(page: Page, viewId: string, request: FormRequest, requestId: string) {
  const respondent = 'token' in request ? request.token : request.actorId;
  return `form-${await requestFingerprint(JSON.stringify([page.createdAt, viewId, respondent, requestId]))}`;
}

async function activeDatabaseForm(db: D1Database, request: FormRequest) {
  const publication = 'token' in request && formUuidPattern.test(request.token)
    ? await readPublicDatabaseForm(db, request.token) : null;
  if ('token' in request && !publication) return formNotAvailable();
  const databaseId = 'databaseId' in request ? request.databaseId : publication!.database_id;
  const viewId = 'viewId' in request ? request.viewId : publication!.view_id;
  const page = await getPage(db, databaseId);
  if (page?.type !== 'database' || page.wrappedKey || !page.workspaceId ||
      !['personal', 'team'].includes(page.scope ?? '') || (publication && publication.database_created_at !== page.createdAt))
    return formNotAvailable();
  const access = 'actorId' in request ? workspaceFormAdmission(page, request.actorId) : { sql: '1', values: [] };
  if (!await db.prepare(`SELECT 1 WHERE ${access.sql} AND NOT ${pageArchiveExistsSql('?')}`)
    .bind(...access.values, page.id).first()) return formNotAvailable();
  const result = await storedForm(db, page, viewId);
  const sharing = 'actorId' in request ? await readDatabaseFormSharing(db, page, viewId) : publication;
  if ('actorId' in request && formAudience(result.view, sharing) !== 'workspace') return formNotAvailable();
  return { ...result, sharing, publication, anonymous: !!publication || sharing?.workspace_anonymous === 1 };
}

async function serveFormAppearance(c: Context<AppEnv>, request: FormRequest, kind: string, key: string) {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  try {
    if (kind !== 'icon' && kind !== 'cover') return formNotAvailable();
    const { DB: db, BUCKET: bucket } = c.env;
    const { page, view } = await activeDatabaseForm(db, request);
    if (formImageAsset(view.form, kind) !== key || !await db.prepare(
      'SELECT 1 FROM uploaded_assets WHERE asset_key=? AND workspace_id=?',
    ).bind(key, page.workspaceId).first()) return formNotAvailable();
    const response = await serveUpload(bucket, key);
    if (!response.ok || !uploadExtension(response.headers.get('Content-Type'))) return formNotAvailable();
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    return response;
  } catch (error) {
    return errorResponse(c, error);
  }
}

async function publicFormRelations(db: D1Database, page: Page, properties: DbProperty[]) {
  const relations = properties.flatMap(({ id, relation }) => relation ? [{ id, target: relation.databaseId }] : []);
  if (!relations.length) return new Set<string>();
  const targets = [...new Set(relations.map(({ target }) => target))];
  const { results } = await db.prepare(`SELECT target.id FROM pages_meta target
    JOIN page_content content ON content.page_id=target.id AND content.type='database'
    WHERE target.id IN (SELECT value FROM json_each(?)) AND target.workspace_id IS ?
      AND target.type='database' AND NULLIF(target.wrapped_key,'') IS NULL AND target.scope IN ('personal','team')
      AND NOT ${pageArchiveExistsSql('target.id')}
      AND (COALESCE((${linkPermissionRankQuery('target.id')}),0)>=1 OR EXISTS(
        SELECT 1 FROM published_pages publication WHERE publication.page_id=target.id
          AND CASE WHEN json_valid(publication.content) THEN json_type(publication.content, '$.rows')='array' END))`)
    .bind(JSON.stringify(targets), page.workspaceId ?? null).all<{ id: string }>();
  const readable = new Set(results.map(({ id }) => id));
  return new Set(relations.filter(({ target }) => readable.has(target)).map(({ id }) => id));
}

async function readFormRelationTarget(db: D1Database, page: Page, id: string, actorId: string | null) {
  const targetPage = await getPage(db, id);
  if (!targetPage || targetPage.type !== 'database' || targetPage.wrappedKey || targetPage.workspaceId !== page.workspaceId ||
      !(await db.prepare(`SELECT 1 WHERE NOT ${pageArchiveExistsSql('?')}`).bind(id).first())) return null;

  let publication: FormRelationPublication | undefined;
  let publishedRows: Map<string, { createdAt: string; name: string }> | undefined;
  if (actorId) {
    if (!(await pagePermission(db, actorId, targetPage))) return null;
  } else if (!(await linkPermission(db, targetPage))) {
    const published = await db.prepare(`SELECT slug, updated_at AS updatedAt, content FROM published_pages
      WHERE page_id=? AND CASE WHEN json_valid(content) THEN json_type(content, '$.rows')='array' END`)
      .bind(id).first<FormRelationPublication & { content: string }>();
    if (!published) return null;
    const data = normalizeDatabase(JSON.parse(published.content));
    publication = { slug: published.slug, updatedAt: published.updatedAt };
    publishedRows = new Map(data.rows.map((row) => [row.id, { createdAt: row.createdAt, name: rowTitle(data, row) }]));
  }

  let snapshot: Awaited<ReturnType<typeof stored>>;
  try {
    snapshot = await stored(db, targetPage, !publication);
  } catch (error) {
    if (error instanceof HttpError) return null;
    throw error;
  }
  const candidates = snapshot.data.rows.flatMap((row) => {
    const published = publishedRows?.get(row.id);
    if (publishedRows && published?.createdAt !== row.createdAt) return [];
    return [{ id: row.id, pageId: row.pageId, name: published?.name ?? rowTitle(snapshot.data, row) }];
  });
  const pageIds = candidates.flatMap(({ pageId }) => pageId ? [pageId] : []);
  const selectable = pageIds.length ? new Set((await db.prepare(`SELECT child.id FROM pages_meta child
    LEFT JOIN page_archives marker ON marker.page_id=child.id AND marker.page_created_at=child.created_at
    WHERE child.id IN (SELECT value FROM json_each(?)) AND child.parent_id=? AND child.workspace_id IS ?
      AND child.type='doc' AND NULLIF(child.wrapped_key,'') IS NULL AND child.scope IN ('personal','team') AND marker.page_id IS NULL`)
    .bind(JSON.stringify(pageIds), targetPage.id, targetPage.workspaceId ?? null).all<{ id: string }>()).results.map(({ id }) => id)) : undefined;
  const rows = candidates.filter(({ pageId }) => !pageId || selectable?.has(pageId));
  return { page: targetPage, updatedAt: snapshot.content.updatedAt, token: snapshot.token, rows, publication };
}

async function formRelationOptions(db: D1Database, page: Page, data: DbData, actorId: string | null, propertyId: string,
  filter: (reference: DbFormReference) => boolean, limit?: number,
) {
  const targetId = data.schema.properties.find(({ id }) => id === propertyId)?.relation?.databaseId;
  const target = targetId && await readFormRelationTarget(db, page, targetId, actorId);
  if (!target) return [];
  const choices: DbFormReference[] = [];
  for (const { id, name } of target.rows) {
    const option = { id, name };
    if (filter(option)) choices.push(option);
    if (choices.length === limit) break;
  }
  return choices;
}

async function formRelationAnswers(db: D1Database, page: Page, actorId: string | null, properties: DbProperty[],
  cells: Record<string, DbValue>, before?: Record<string, DbValue>,
) {
  const selection: FormRelationSelection = { actorId, targets: [] };
  const answers = new Map<string, DbFormReference[]>();
  const targets = new Map<string, NonNullable<Awaited<ReturnType<typeof readFormRelationTarget>>>>();
  for (const { id, relation } of properties) {
    const current = cells[id], previous = before?.[id];
    if (!relation || !Array.isArray(current)) continue;
    const added = current.filter((value) => !Array.isArray(previous) || !previous.includes(value));
    if (!added.length) continue;
    const targetId = relation.databaseId;
    let target = targets.get(targetId);
    if (!target) {
      target = await readFormRelationTarget(db, page, targetId, actorId) ?? deny('A related database is no longer available', 400);
      targets.set(targetId, target);
    }
    const rows = new Map(target.rows.map((row) => [row.id, row]));
    const selected = added.map((rowId) => rows.get(String(rowId)) ?? deny('A related page is no longer available', 400));
    let guard = selection.targets.find(({ id }) => id === targetId);
    if (!guard) {
      guard = { id: targetId, createdAt: target.page.createdAt, updatedAt: target.updatedAt, token: target.token,
        pageIds: [], publication: target.publication };
      selection.targets.push(guard);
    }
    for (const { pageId } of selected) if (pageId && !guard.pageIds.includes(pageId)) guard.pageIds.push(pageId);
    answers.set(id, selected.map(({ id, name }) => ({ id, name })));
  }
  return { selection, answers };
}

async function responseSharing(db: D1Database, page: Page, view: DbView, data: DbData,
  share: DatabaseFormSharingRow | null, canChange: boolean,
): Promise<DbFormSharing> {
  const publicRelations = await publicFormRelations(db, page, data.schema.properties);
  const excluded = databaseFormResponseQuestions(view.form?.questions ?? [], data.schema.properties)
    .filter(({ type, propertyId }) => !supportsPublicFormQuestion(type, publicRelations.has(propertyId))).map(({ label }) => label);
  return { audience: formAudience(view, share), canChange, ...(share?.public_token && { publicToken: share.public_token }),
    ...(share?.submission_access && share.submission_access !== 'none' && { submissionAccess: share.submission_access }),
    ...(share?.workspace_anonymous === 1 && { workspaceAnonymous: true }),
    ...(excluded.length && { publicExcludedQuestions: excluded }),
    ...(publicRelations.size && { publicRelationQuestions: [...publicRelations] }) };
}

databaseRouter.get('/:id/forms/:viewId/sharing', async (c) => {
  try {
    const page = await allowed(c, c.req.param('id'));
    const { old, view } = await storedForm(c.env.DB, page, c.req.param('viewId'));
    const canChange = await pagePermission(c.env.DB, c.get('userId'), page, false) === 'full';
    const share = await readDatabaseFormSharing(c.env.DB, page, view.id);
    c.header('Cache-Control', 'no-store');
    return c.json(await responseSharing(c.env.DB, page, view, old.data, share, canChange));
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.put('/:id/forms/:viewId/sharing', async (c) => {
  try {
    const { audience, workspaceAnonymous, submissionAccess } = (await readBody(c) ?? {}) as {
      audience?: unknown; workspaceAnonymous?: unknown; submissionAccess?: unknown;
    };
    if (audience !== 'closed' && audience !== 'workspace' && audience !== 'public') return deny('Invalid form audience');
    if (workspaceAnonymous !== undefined && typeof workspaceAnonymous !== 'boolean') return deny('Invalid form anonymity setting');
    const access = DATABASE_FORM_SUBMISSION_ACCESS.find((permission) => permission === submissionAccess);
    if (submissionAccess !== undefined && !access) return deny('Invalid form submission access');
    const page = await allowed(c, c.req.param('id'));
    const actorId = c.get('userId');
    if (!page.workspaceId || await pagePermission(c.env.DB, actorId, page, false) !== 'full')
      return deny('Full database access is required to change form sharing', 403);
    const { old, view } = await storedForm(c.env.DB, page, c.req.param('viewId'));
    const share = await saveDatabaseFormSharing(c.env.DB, page, view.id, actorId, old.raw, audience,
      { workspaceAnonymous, submissionAccess: access });
    if (!share) return deny('The form changed. Reload and try again.', 409);
    c.header('Cache-Control', 'no-store');
    return c.json(await responseSharing(c.env.DB, page, view, old.data, share, true));
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.get('/:id/forms/:viewId/people', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const db = c.env.DB;
    const databaseId = c.req.param('id');
    const viewId = c.req.param('viewId');
    const actorId = c.get('userId');
    const preview = c.req.query('preview') === 'true';
    const result = preview
      ? await storedForm(db, await allowed(c, databaseId, true), viewId)
      : await activeDatabaseForm(db, { databaseId, viewId, actorId });
    if (!preview && !databaseFormResponseQuestions(result.view.form?.questions ?? [], result.old.data.schema.properties)
      .some(({ type }) => type === 'person')) return formNotAvailable();
    const { results } = await searchFormPeople(db, result.page, actorId, (c.req.query('q') ?? '').trim().slice(0, 120));
    return c.json(results);
  } catch (error) {
    return errorResponse(c, error);
  }
});

async function searchFormRelation(c: Context<AppEnv>, request: FormRequest, propertyId: string, preview = false) {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  try {
    const db = c.env.DB;
    const editorPreview = preview && 'actorId' in request;
    const { page, view, old } = editorPreview
      ? await storedForm(db, await allowed(c, request.databaseId, true), request.viewId)
      : await activeDatabaseForm(db, request);
    const publicRelations = 'token' in request ? await publicFormRelations(db, page, old.data.schema.properties) : undefined;
    if (!editorPreview && !databaseFormResponseSchema(view, old.data.schema.properties, old.data.title, publicRelations).questions
      .some((question) => question.propertyId === propertyId && question.type === 'relation')) return formNotAvailable();
    const query = (c.req.query('q') ?? '').trim().slice(0, 120).toLowerCase();
    const actorId = 'token' in request || (editorPreview && c.req.query('public') === 'true') ? null : request.actorId;
    return c.json(await formRelationOptions(db, page, old.data, actorId, propertyId, ({ name }) => name.toLowerCase().includes(query), 50));
  } catch (error) {
    return errorResponse(c, error);
  }
}

databaseRouter.get('/:id/forms/:viewId/relations/:propertyId', (c) => searchFormRelation(c,
  { databaseId: c.req.param('id'), viewId: c.req.param('viewId'), actorId: c.get('userId') },
  c.req.param('propertyId'), c.req.query('preview') === 'true'));

databaseRouter.on(['GET', 'PUT'], '/:id/forms/:viewId/email-copy', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const { DB: db } = c.env;
    const user = c.get('user');
    const page = await allowed(c, c.req.param('id'), true);
    if (!page.workspaceId || permissionRank(await pagePermission(db, user.id, page, false)) < permissionRank('edit'))
      return deny('Database edit access is required to change email copies', 403);
    const { old, view } = await storedForm(db, page, c.req.param('viewId'));
    const mailConfigured = formEmailAvailable(c.env);
    const emailVerified = user.emailVerified && !!user.email;
    if (c.req.method === 'PUT') {
      const { enabled } = (await readBody(c) ?? {}) as { enabled?: unknown };
      if (typeof enabled !== 'boolean') return deny('Invalid form email preference');
      if (enabled) {
        if (!mailConfigured) return deny('Form email is not configured', 409);
        if (!emailVerified) return deny('A verified email address is required', 409);
        if (!await addFormEmailSubscription(db, page, view.id, user.id, old.raw))
          return deny('The form changed. Reload and try again.', 409);
      } else await removeFormEmailSubscription(db, page, view.id, user.id);
    }
    return c.json<DbFormEmailPreference>({
      mailConfigured, emailVerified, enabled: await hasFormEmailSubscription(db, page, view.id, user.id),
    });
  } catch (error) {
    return errorResponse(c, error);
  }
});

async function readFormSubmission(c: Context<AppEnv>) {
  const limit = 256 * 1024;
  const size = Number(c.req.header('Content-Length'));
  if (size > limit) return deny('Form response is too large', 413);
  const reader = c.req.raw.body?.getReader();
  if (!reader) return deny('Invalid form submission');
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        return deny('Form response is too large', 413);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally { reader.releaseLock(); }
  try {
    const body = JSON.parse(text + decoder.decode()) as { submissionId?: unknown; answers?: unknown; expectedAnonymous?: unknown } | null;
    const requestId = typeof body?.submissionId === 'string' ? body.submissionId.toLowerCase() : '';
    if (body && formUuidPattern.test(requestId) && (body.expectedAnonymous === undefined || typeof body.expectedAnonymous === 'boolean'))
      return { requestId, answers: body.answers, expectedAnonymous: body.expectedAnonymous };
  } catch { /* Invalid JSON is reported as an invalid submission. */ }
  return deny('Invalid form submission');
}

async function readFormUpload(c: Context<AppEnv>) {
  if (Number(c.req.header('Content-Length')) > MAX_FORM_FILE_BYTES) return deny('File exceeds 5 MB', 413);
  const reader = c.req.raw.body?.getReader();
  if (!reader) return deny('File is required');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_FORM_FILE_BYTES) {
        await reader.cancel();
        return deny('File exceeds 5 MB', 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (!size) return deny('File is required');
  const content = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    content.set(chunk, offset);
    offset += chunk.length;
  }
  return content.buffer;
}

async function stageFormFile(c: Context<AppEnv>, page: Page, target: FormUploadTarget, propertyId: string) {
  const { DB: db, BUCKET: bucket } = c.env;
  const encodedName = c.req.header('X-Form-Filename');
  if (!encodedName || encodedName.length > 2400) return deny('Invalid filename');
  let name: string;
  try { name = decodeURIComponent(encodedName); } catch { return deny('Invalid filename'); }
  const content = await readFormUpload(c);
  const key = formUploadKey(name);
  if (!await reserveFormUpload(db, page, target, propertyId, key, Date.now()))
    return deny('Too many uploads', 429);
  await bucket.put(key, content, { httpMetadata: { contentType: 'application/octet-stream' } });
  if (!await finishFormUpload(db, key)) {
    await bucket.delete(key);
    return deny('This upload expired', 409);
  }
  return c.json({ url: `/uploads/${key}` });
}

async function uploadDatabaseFormFile(c: Context<AppEnv>, request: FormRequest) {
  c.header('Cache-Control', 'no-store');
  try {
    const submissionId = c.req.param('submissionId') ?? '';
    const propertyId = c.req.param('propertyId') ?? '';
    if (!formUuidPattern.test(submissionId)) return deny('Invalid form submission');
    const { page, view, old } = await activeDatabaseForm(c.env.DB, request);
    const question = databaseFormResponseSchema(view, old.data.schema.properties, old.data.title).questions
      .find((entry) => entry.propertyId === propertyId);
    if (question?.type !== 'file') return formNotAvailable();
    const rowId = await formResponseRowId(page, view.id, request, submissionId);
    if (old.data.rows.some(({ id }) => id === rowId)) return deny('The response was already submitted', 409);
    return await stageFormFile(c, page, { viewId: view.id, rowId }, propertyId);
  } catch (error) {
    return errorResponse(c, error);
  }
}

type FormResponseCommitOptions = DatabaseCommitOptions & (
  { formResponse: DatabaseFormAdmission } | { formSubmissionEdit: NonNullable<DatabaseCommitOptions['formSubmissionEdit']> }
);

type GuardedReciprocalWrite = Awaited<ReturnType<typeof prepareDatabaseCommit>> & {
  pageId: string;
  guard: { sql: string; values: unknown[] };
};

async function commitGuardedReciprocalWrites(db: D1Database, writes: readonly GuardedReciprocalWrite[]) {
  const checks = writes.map(({ pageId, token, guard }) => db.prepare(`SELECT CASE WHEN ${guard.sql}
    AND EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)
    THEN 1 ELSE json('database_reciprocal_conflict') END`).bind(...guard.values, pageId, token));
  try {
    await db.batch([...writes.flatMap(({ statements }) => statements), ...checks]);
    return true;
  } catch (error) {
    if (error instanceof Error && /malformed JSON/i.test(error.message)) return false;
    throw error;
  }
}

async function commitReciprocalTemplateOccurrence(
  db: D1Database, source: Page, previous: Awaited<ReturnType<typeof stored>>, next: DbData,
  child: Child, occurrence: RepeatCreation, activity?: ReturnType<typeof workspaceActivityActor>,
) {
  const actorId = occurrence.repeat.actor_id;
  const plans = new Map([[source.id, { page: source, previous, data: next } satisfies ReciprocalDatabaseWrite]]);
  const staged = await planReciprocalRelationEdits(new Map([[source.id, { previous: previous.data, data: next }]]), async (id) => {
    const page = await getPage(db, id);
    if (!page || page.workspaceId !== source.workspaceId || !await canCreateDatabaseRelation(db, page, actorId))
      return deny('The template author needs access to both sides of the two-way relation', 403);
    const old = await stored(db, page);
    plans.set(id, { page, previous: old, data: old.data });
    return { previous: old.data, data: old.data };
  }, actorId, new Date(occurrence.processedAt), false);
  const writes: GuardedReciprocalWrite[] = [];
  for (const [id, { page, previous }] of plans) {
    const local = id === source.id;
    const data = staged.get(id)!.data;
    const children = local ? [{ ...child, row: data.rows.find((row) => row.id === child.row.id)! }] : [];
    const write = await prepareDatabaseCommit(db, page, previous, data, children,
      data.revision !== previous.data.revision, local ? occurrence : undefined, activity,
      { editorId: actorId, trackRowEdits: true });
    writes.push({ ...write, pageId: id, guard: databaseRelationWriteGuard(page, actorId) });
  }
  return commitGuardedReciprocalWrites(db, writes);
}

async function commitDatabaseFormReciprocalLinks(
  db: D1Database, source: Page, previous: Awaited<ReturnType<typeof stored>>, next: DbData,
  children: Child[], options: FormResponseCommitOptions, activity?: ReturnType<typeof workspaceActivityActor>,
) {
  if (!reciprocalRelationCellsChanged(previous.data, next))
    return await commit(db, source, previous, next, children, true, undefined, activity, options);

  const active = (page: Page) => ({
    sql: `EXISTS (SELECT 1 FROM pages_meta live
      WHERE live.id=? AND live.created_at=? AND live.workspace_id IS ? AND live.type='database'
        AND live.scope IN ('personal','team') AND NULLIF(live.wrapped_key,'') IS NULL
        AND NOT ${pageArchiveExistsSql('live.id')}
        AND NOT ${retiredPrimarySourceSql('live.id', 'live.created_at')})`,
    values: [page.id, page.createdAt, source.workspaceId ?? null],
  });
  const plans = new Map([[source.id, { page: source, previous, data: next } satisfies ReciprocalDatabaseWrite]]);
  // Admission and the checked relation choices authorize derived updates only. A form cannot replace
  // somebody else's existing one-page back-link, even when the respondent can read the target.
  const staged = await planReciprocalRelationEdits(new Map([[source.id, { previous: previous.data, data: next }]]), async (id) => {
    const page = await getPage(db, id);
    if (!page || page.workspaceId !== source.workspaceId)
      return deny('A related database is no longer available', 409);
    const guard = active(page);
    if (!await db.prepare(`SELECT 1 WHERE ${guard.sql}`).bind(...guard.values).first())
      return deny('A related database is no longer available', 409);
    const old = await stored(db, page);
    plans.set(id, { page, previous: old, data: old.data });
    return { previous: old.data, data: old.data };
  }, options.editorId, new Date(), false);

  const writes: GuardedReciprocalWrite[] = [];
  // The response write validates the selected targets' old revisions, so it goes before their inverse writes.
  for (const [id, { page, previous }] of plans) {
    const data = staged.get(id)!.data;
    const local = id === source.id;
    const write = await prepareDatabaseCommit(db, page, previous, data, local ? children : [],
      data.revision !== previous.data.revision, undefined, local ? activity : undefined,
      local ? options : {});
    writes.push({ ...write, pageId: id, guard: active(page) });
  }
  return commitGuardedReciprocalWrites(db, writes);
}

async function databaseFormResponse(c: Context<AppEnv>, request: FormRequest, submit = false) {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  try {
    const db = c.env.DB;
    if (!submit) {
      const { page, old, view, anonymous } = await activeDatabaseForm(db, request);
      const responseIdentity = anonymous ? { kind: 'anonymous' as const } : {
        kind: 'named' as const, name: c.get('user').name || c.get('user').username,
      };
      const publicRelations = 'token' in request ? await publicFormRelations(db, page, old.data.schema.properties) : undefined;
      const schema = databaseFormResponseSchema(view, old.data.schema.properties, old.data.title, publicRelations);
      const icon = formImageAsset(view.form, 'icon'), cover = formImageAsset(view.form, 'cover');
      const path = formAppearancePath(request);
      return c.json({ ...schema, responseIdentity,
        ...(icon && { icon: `image:${path}/icon/${encodeURIComponent(icon)}` }),
        ...(cover && { cover: `image:${formCoverImage(schema.cover)!.position}:${path}/cover/${encodeURIComponent(cover)}` }),
      });
    }
    const { requestId, answers, expectedAnonymous } = await readFormSubmission(c);
    const actorId = 'actorId' in request ? request.actorId : undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      const { page, old, view, sharing, publication, anonymous } = await activeDatabaseForm(db, request);
      const rowId = await formResponseRowId(page, view.id, request, requestId);
      const existing = old.data.rows.find(({ id }) => id === rowId);
      if (existing?.createdBy && existing.createdBy !== actorId) return deny('This submission identifier was already used', 409);
      if (!existing && expectedAnonymous !== undefined && expectedAnonymous !== anonymous)
        return c.json({ code: 'form_identity_changed', error: 'The form’s response identity setting changed.' }, 409);
      if (existing) {
        const responsePage = actorId && existing.pageId ? await getPage(db, existing.pageId) : null;
        const granted = responsePage && await formSubmissionScope(db, responsePage) &&
          await pagePermission(db, actorId!, responsePage, false);
        return c.json<DbFormSubmitResult>({ success: true, ...(granted && { responsePageId: responsePage.id }) });
      }
      const publicRelations = 'token' in request ? await publicFormRelations(db, page, old.data.schema.properties) : undefined;
      const cells = databaseFormResponseCells(old.data, view, answers, publicRelations);
      const formPeople = actorId ? { actorId, ids: formPersonIds(old.data.schema.properties, cells) } : undefined;
      if (formPeople && !await formPeopleAreSelectable(db, page, formPeople))
        return deny('A selected person is no longer available', 400);
      const relations = await formRelationAnswers(db, page, actorId ?? null, old.data.schema.properties, cells);
      const now = new Date(), stamp = now.toISOString();
      const creditedActor = anonymous ? undefined : actorId;
      const next = applyDatabaseMutation(old.data, {
        type: 'row.add', row: { id: rowId, cells, createdAt: stamp, updatedAt: stamp }, templateId: null,
      }, creditedActor, now);
      const window = Math.floor(now.getTime() / 60_000);
      if (publication?.response_window === window && publication.response_count >= PUBLIC_FORM_RESPONSE_LIMIT) {
        c.header('Retry-After', String(Math.ceil(((window + 1) * 60_000 - now.getTime()) / 1000)));
        return deny('Too many responses. Try again shortly.', 429);
      }
      const submissionAccess: DbFormSubmissionAccess = sharing?.submission_access ?? 'none';
      const formResponse: DatabaseFormAdmission = 'token' in request
        ? { kind: 'public', token: request.token, viewId: view.id, window }
        : { kind: 'workspace', viewId: view.id, actorId: request.actorId, anonymous, submissionAccess };
      const children: Child[] = [];
      let formSubmission: DatabaseFormSubmissionGrant | undefined;
      let formUpload: FormUploadCommit | undefined;
      const files: FormUploadCommit['files'] = [];
      for (const property of old.data.schema.properties) {
        const urls = cells[property.id];
        if (property.type !== 'file' || !Array.isArray(urls)) continue;
        if (urls.length > MAX_FORM_FILES_PER_QUESTION) return deny('Too many attached files');
        for (const url of urls) {
          if (typeof url !== 'string' || !url.startsWith('/uploads/') || !isFormFileKey(url.slice(9)))
            return deny('Files must be uploaded through this form');
          files.push({ key: url.slice(9), propertyId: property.id });
        }
      }
      if (files.length || (creditedActor && submissionAccess !== 'none')) {
        const row = next.rows.find(({ id }) => id === rowId)!;
        const pageId = row.pageId = newId();
        children.push({ pageId, row, content: '' });
        if (files.length) {
          if (new Set(files.map(({ key }) => key)).size !== files.length) return deny('A file was used more than once');
          formUpload = { target: { viewId: view.id, rowId }, pageId, files };
          if (!await formUploadsReady(db, page, formUpload, now.getTime())) {
            if ((await getPageContent(db, page.id))?.content !== old.raw) continue;
            return c.json({ code: 'form_attachment_unavailable', error: 'An attachment expired or belongs to another response.' }, 409);
          }
        }
        if (creditedActor && submissionAccess !== 'none') {
          const propertyIds = visibleDatabaseFormQuestions(view.form?.questions ?? [], cells).map(({ propertyId }) => propertyId);
          formSubmission = { pageId, rowId, actorId: creditedActor, permission: submissionAccess,
            grantedBy: sharing?.submission_granted_by ?? null, propertyIds };
        }
      }
      let formEmail: FormEmailCopy | undefined;
      if (formEmailAvailable(c.env)) {
        const form = databaseFormResponseSchema(view, old.data.schema.properties, old.data.title, publicRelations);
        const people = await recordedFormPeople(db, formPeople?.ids ?? []);
        formEmail = formEmailCopy(rowId, { ...form, questions: form.questions.map((question) => {
          const references = question.type === 'person' ? people : relations.answers.get(question.propertyId);
          return references ? { ...question, options: references.map(({ id, name }) => ({ id, name, color: 'default' as const })) } : question;
        }) }, cells);
      }
      if (await commitDatabaseFormReciprocalLinks(db, page, old, next, children,
        { formResponse, formEmail, formPeople, formRelations: relations.selection, formSubmission, formUpload,
          editorId: creditedActor, trackRowEdits: !!creditedActor }, creditedActor ? workspaceActivityActor(c.get('user')) : undefined))
        return c.json<DbFormSubmitResult>({ success: true, ...(formSubmission && { responsePageId: formSubmission.pageId }) });
    }
    return deny('The database changed repeatedly. Please retry.', 409);
  } catch (error) {
    return errorResponse(c, error);
  }
}

databaseRouter.on(['GET', 'POST'], '/:id/forms/:viewId', (c) => databaseFormResponse(c, {
  databaseId: c.req.param('id'), viewId: c.req.param('viewId'), actorId: c.get('userId'),
}, c.req.method === 'POST'));
publicDatabaseFormRouter.on(['GET', 'POST'], '/:token', (c) => databaseFormResponse(c,
  { token: c.req.param('token') }, c.req.method === 'POST'));
databaseRouter.get('/:id/forms/:viewId/appearance/:kind/:key', (c) => serveFormAppearance(c,
  { databaseId: c.req.param('id'), viewId: c.req.param('viewId'), actorId: c.get('userId') }, c.req.param('kind'), c.req.param('key')));
publicDatabaseFormRouter.get('/:token/appearance/:kind/:key', (c) => serveFormAppearance(c,
  { token: c.req.param('token') }, c.req.param('kind'), c.req.param('key')));
databaseRouter.post('/:id/forms/:viewId/files/:submissionId/:propertyId', (c) => uploadDatabaseFormFile(c, {
  databaseId: c.req.param('id'), viewId: c.req.param('viewId'), actorId: c.get('userId'),
}));
publicDatabaseFormRouter.post('/:token/files/:submissionId/:propertyId', (c) => uploadDatabaseFormFile(c, { token: c.req.param('token') }));
publicDatabaseFormRouter.get('/:token/relations/:propertyId', (c) => searchFormRelation(c,
  { token: c.req.param('token') }, c.req.param('propertyId')));
publicDatabaseFormRouter.get('/:token/places', async (c) => {
  try {
    const { old, view } = await activeDatabaseForm(c.env.DB, { token: c.req.param('token') });
    if (!databaseFormResponseQuestions(view.form?.questions ?? [], old.data.schema.properties).some(({ type }) => type === 'place'))
      return formNotAvailable();
    return searchPlaces(c);
  } catch (error) {
    return errorResponse(c, error);
  }
});

async function scopedFormSubmission(c: Context<AppEnv>, pageId: string) {
  const db = c.env.DB;
  const actorId = c.get('userId');
  const child = await getPage(db, pageId);
  if (child?.type !== 'doc' || child.wrappedKey || !child.parentId) return deny('Submission page not found', 404);
  const scope = await formSubmissionScope(db, child);
  const permission = scope && await pagePermission(db, actorId, child, false);
  if (!scope || !permission) return deny('Submission page not found', 404);
  const page = await getPage(db, scope.database_id);
  if (page?.type !== 'database' || page.wrappedKey || page.createdAt !== scope.database_created_at ||
      page.workspaceId !== child.workspaceId) return deny('Submission page not found', 404);
  const old = await stored(db, page, false);
  const row = old.data.rows.find(({ id, pageId: rowPageId }) => id === scope.row_id && rowPageId === child.id);
  if (!row) return deny('Submission page not found', 404);
  const properties = old.data.schema.properties.filter(({ type }) => type !== 'title');
  const questions = databaseFormResponseQuestions((JSON.parse(scope.property_ids) as string[]).map((propertyId) => ({ propertyId })), properties);
  const canEdit = permissionRank(permission) >= permissionRank('edit') && !!await db.prepare(
    `SELECT 1 WHERE NOT ${pageArchiveExistsSql('?')}`,
  ).bind(child.id).first();
  return { page, child, old, row, questions, actorId, canEdit };
}

async function projectFormSubmission(
  db: D1Database, { actorId, page, old, canEdit, questions }: Awaited<ReturnType<typeof scopedFormSubmission>>, row: DbRow,
): Promise<DbFormSubmissionPage> {
  const cells = Object.fromEntries(questions.map(({ propertyId }) => [propertyId, row.cells[propertyId] ?? null]));
  const ids = formPersonIds(questions.map(({ propertyId: id, type }) => ({ id, type })), cells);
  const people = await recordedFormPeople(db, ids);
  const relatedPages = Object.fromEntries(await Promise.all(questions.flatMap(({ type, propertyId }) => {
    const value = cells[propertyId];
    return type === 'relation' && Array.isArray(value) && value.length
      ? [formRelationOptions(db, page, old.data, actorId, propertyId, ({ id }) => value.includes(id))
        .then((options) => [propertyId, options] as const)] : [];
  })));
  return { questions, canEdit, cells, ...(people.length && { people }), ...(Object.keys(relatedPages).length && { relatedPages }) };
}

databaseRouter.get('/submission-pages/:pageId', async (c) => {
  try {
    const scope = await scopedFormSubmission(c, c.req.param('pageId'));
    c.header('Cache-Control', 'no-store');
    return c.json(await projectFormSubmission(c.env.DB, scope, scope.row));
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.get('/submission-pages/:pageId/people', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const { page, actorId, canEdit, questions } = await scopedFormSubmission(c, c.req.param('pageId'));
    if (!canEdit || !questions.some(({ type }) => type === 'person')) return deny('People search is unavailable', 403);
    const { results } = await searchFormPeople(c.env.DB, page, actorId, (c.req.query('q') ?? '').trim().slice(0, 120));
    return c.json(results);
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.get('/submission-pages/:pageId/relations/:propertyId', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const { page, actorId, old, canEdit, questions } = await scopedFormSubmission(c, c.req.param('pageId'));
    const propertyId = c.req.param('propertyId');
    if (!canEdit || !questions.some((question) => question.propertyId === propertyId && question.type === 'relation'))
      return deny('Related pages search is unavailable', 403);
    const query = (c.req.query('q') ?? '').trim().slice(0, 120).toLowerCase();
    return c.json(await formRelationOptions(c.env.DB, page, old.data, actorId, propertyId,
      ({ name }) => name.toLowerCase().includes(query), 50));
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.post('/submission-pages/:pageId/files/:propertyId', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const { page, child, row, questions, actorId, canEdit } = await scopedFormSubmission(c, c.req.param('pageId'));
    if (!canEdit) return deny('Access denied', 403);
    const propertyId = c.req.param('propertyId');
    if (!questions.some((question) => question.propertyId === propertyId && question.type === 'file'))
      return deny('Unknown attachment question', 404);
    return await stageFormFile(c, page, { child, actorId, rowId: row.id }, propertyId);
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.put('/submission-pages/:pageId', async (c) => {
  try {
    const { changes } = (await readBody(c) ?? {}) as { changes?: Record<string, { before: DbValue; after: DbValue }> };
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return deny('Invalid submission answers');
    c.header('Cache-Control', 'no-store');
    for (let attempt = 0; attempt < 8; attempt++) {
      const scope = await scopedFormSubmission(c, c.req.param('pageId'));
      const { page, child, old, row, actorId } = scope;
      if (!scope.canEdit) return deny('Access denied', 403);
      const fields = new Map(scope.questions.map(({ propertyId, type }) => [propertyId, type]));
      const cells: Record<string, DbValue> = Object.create(null);
      const files: FormUploadCommit['files'] = [];
      for (const [key, change] of Object.entries(changes)) {
        if (!fields.has(key) || !change || !Object.hasOwn(change, 'before') || !Object.hasOwn(change, 'after'))
          return deny('Unknown or invalid submission answer');
        const saved = row.cells[key] ?? null;
        if (equal(saved, change.after)) continue;
        if (!equal(saved, change.before)) return deny('The response changed. Reload before saving.', 409);
        if (fields.get(key) === 'file') {
          if (!Array.isArray(change.after) || change.after.length > MAX_FORM_FILES_PER_QUESTION)
            return deny('Invalid attachment change');
          const existing = new Set(Array.isArray(saved) ? saved : []);
          for (const url of change.after) {
            if (existing.has(url)) continue;
            if (typeof url !== 'string' || !url.startsWith('/uploads/') || !isFormFileKey(url.slice(9)))
              return deny('Files must be uploaded through this response');
            files.push({ key: url.slice(9), propertyId: key });
          }
        }
        cells[key] = change.after;
      }
      if (!Object.keys(cells).length) return c.json(await projectFormSubmission(c.env.DB, scope, row));
      const next = applyDatabaseMutation(old.data, { type: 'row.update', id: row.id, cells }, actorId);
      if (next.revision === old.data.revision) return c.json(await projectFormSubmission(c.env.DB, scope, row));
      const updated = next.rows.find(({ id }) => id === row.id)!;
      const formPeople = { actorId, ids: formPersonIds(old.data.schema.properties, updated.cells, row.cells) };
      if (!await formPeopleAreSelectable(c.env.DB, page, formPeople)) return deny('A selected person is no longer available', 400);
      const relations = await formRelationAnswers(c.env.DB, page, actorId, old.data.schema.properties, updated.cells, row.cells);
      let formUpload: FormUploadCommit | undefined;
      if (files.length) {
        if (new Set(files.map(({ key }) => key)).size !== files.length) return deny('A file was used more than once');
        formUpload = { target: { child, actorId, rowId: row.id }, pageId: child.id, files };
        if (!await formUploadsReady(c.env.DB, page, formUpload, Date.now())) {
          if ((await getPageContent(c.env.DB, page.id))?.content !== old.raw) continue;
          return c.json({ code: 'form_attachment_unavailable', error: 'An attachment expired or belongs to another response.' }, 409);
        }
      }
      if (await commitDatabaseFormReciprocalLinks(c.env.DB, page, old, next, [],
        { editorId: actorId, trackRowEdits: true, formUpload, formPeople, formRelations: relations.selection,
          formSubmissionEdit: { page: child, actorId, rowId: row.id } }, workspaceActivityActor(c.get('user')))) {
        return c.json(await projectFormSubmission(c.env.DB, scope, updated));
      }
    }
    return deny('The response changed repeatedly. Please retry.', 409);
  } catch (error) {
    return errorResponse(c, error);
  }
});

/** Generic page trash must use the database's row deletion transaction. */
export async function deleteDatabaseRowPage(
  c: Context<AppEnv>,
  page: Page,
): Promise<Response | null> {
  try {
    const linked = await linkedRowPage(c, page);
    if (!linked) return null;
    const result = await mutate(c, { type: 'row.delete', id: linked.rowId }, linked.databaseId);
    return c.json({ success: true, revision: result.data.revision });
  } catch (error) {
    return errorResponse(c, error);
  }
}

/** A source opened directly must go through the containing database's trash checks. */
export async function deleteOwnedDatabaseSourcePage(c: Context<AppEnv>, page: Page): Promise<Response | null> {
  if (page.type !== 'database') return null;
  try {
    const hostId = await ownedDatabaseSourceHost(c.env.DB, page.id);
    return hostId ? await trashOwnedDatabaseSource(c, page.id, hostId, null) : null;
  } catch (error) {
    return errorResponse(c, error);
  }
}

/** A generic reparent would leave the row's canonical page mapping dangling. */
export async function rejectDatabaseRowPageMove(
  c: Context<AppEnv>,
  page: Page,
  nextParentId: string | null,
): Promise<Response | null> {
  if (nextParentId === page.parentId) return null;
  try {
    if (page.type === 'database' && await ownedDatabaseSourceHost(c.env.DB, page.id))
      return c.json({ error: 'Move the data source through its containing database' }, 409);
    return (await linkedRowPage(c, page))
      ? c.json(
          {
            error:
              'Database row pages must remain in their database. Move the row through database views.',
          },
          409,
        )
      : null;
  } catch (error) {
    return errorResponse(c, error);
  }
}

databaseRouter.post('/:id/mutate', async (c) => {
  try {
    const result = await mutate(c, (await readBody(c)) as DbMutation);
    const data = await decorate(c, result.page, result.data);
    return c.json({ ...data, ...(result.rowHistory && { rowHistory: result.rowHistory }),
      ...(result.deletedProperty && { deletedProperty: result.deletedProperty }),
      ...(result.buttonCreatedItem && { buttonCreatedItem: result.buttonCreatedItem }),
      ...(result.buttonCreatedItems && { buttonCreatedItems: result.buttonCreatedItems }),
      ...(result.buttonOpened && { buttonOpened: result.buttonOpened }),
      ...(result.buttonOpenedUrl && { buttonOpenedUrl: result.buttonOpenedUrl }),
      ...(result.buttonConfirmationMessage !== undefined && { buttonConfirmationMessage: result.buttonConfirmationMessage }) });
  } catch (error) {
    return errorResponse(c, error);
  }
});

async function allowedPropertyArchive(c: Context<AppEnv>) {
  const page = await allowed(c, c.req.param('id')!, true);
  const workspace = c.get('workspaceId');
  if ((workspace && workspace !== page.workspaceId) ||
      permissionRank(await pagePermission(c.env.DB, c.get('userId'), page, false)) < permissionRank('edit'))
    return deny('Access denied', 403);
  if (await databasePrimarySourceRetired(c.env.DB, page)) return deny('Choose an active data source', 409);
  c.header('Cache-Control', 'no-store');
  return page;
}

databaseRouter.get('/:id/deleted-properties', async (c) => {
  try {
    const page = await allowedPropertyArchive(c);
    return c.json({ properties: await listDeletedDatabaseProperties(c.env.DB, page) });
  } catch (error) {
    return errorResponse(c, error);
  }
});

type DeletedPropertyRecord = NonNullable<Awaited<ReturnType<typeof deletedDatabaseProperty>>>;

function restoredReciprocalSelection(source: DbData, inverseId: string, limit?: 1) {
  const activeSources = new Set(source.rows.map(({ id }) => id));
  const incoming = new Map<string, Set<string>>();
  for (const row of source.rows) {
    const values = row.cells[inverseId];
    if (!Array.isArray(values)) continue;
    for (const value of values) if (typeof value === 'string') {
      const ids = incoming.get(value);
      if (ids) ids.add(row.id);
      else incoming.set(value, new Set([row.id]));
    }
  }
  const select = (id: string, saved?: DbValue) => {
    const archived = Array.isArray(saved) ? saved.filter((value): value is string => typeof value === 'string') : [];
    const added = incoming.get(id);
    if (!archived.length && !added?.size) return;
    const values = reconcileReciprocalRelationValues(archived, activeSources, added ?? new Set());
    if (limit === 1 && values.length > 1 && values.some((value) => !archived.includes(value)))
      return deny('Resolve the conflicting links before restoring the one-page relation', 409);
    return values;
  };
  return { select, incomingRowIds: [...incoming.keys()] };
}

async function restoreArchivedDatabaseRelation(
  c: Context<AppEnv>, source: Page, previous: Awaited<ReturnType<typeof stored>>, deleted: DeletedPropertyRecord,
) {
  const db = c.env.DB, actorId = c.get('userId');
  const { property, reciprocalArchive } = deleted.archive;
  const relation = property.relation!;
  const inverseId = relation.inversePropertyId!;
  const peer = source.id === relation.databaseId ? source : await getPage(db, relation.databaseId);
  const target = peer?.createdAt === reciprocalArchive!.databaseCreatedAt && peer.type === 'database' &&
    !peer.wrappedKey && peer.workspaceId === source.workspaceId ? peer : undefined;
  const sameDatabase = source.id === target?.id;
  const other = target && (sameDatabase ? previous : await stored(db, target));
  const inverse = other?.data.schema.properties.find(({ id }) => id === inverseId);
  const restoredProperty = { propertyId: deleted.id, deletionId: deleted.deletionId, actorId };
  if (target && other && inverse?.relation?.databaseId === source.id && inverse.relation.inversePropertyId === deleted.id &&
      inverse.relation.inverseArchiveId === deleted.deletionId) {
    await editableReciprocalDatabase(c, source, source.id);
    await editableReciprocalDatabase(c, source, target.id);
    if (structureLockedFor(other.data, actorId)) throw new DatabaseStructureLockedError();
    const { inverseArchiveId: _archive, ...pairedRelation } = inverse.relation;
    const peerData: DbData = {
      ...other.data, revision: other.data.revision + 1,
      schema: { properties: other.data.schema.properties.map((field) => field.id === inverseId
        ? { ...field, relation: pairedRelation } : field) },
    };
    const restored = restoreDatabaseProperty(sameDatabase ? peerData : previous.data, deleted.archive);
    const { select, incomingRowIds } = restoredReciprocalSelection(peerData, inverseId, relation.limit);
    const data: DbData = { ...restored, revision: previous.data.revision + 1, rows: restored.rows.map((row) => {
      const values = select(row.id, row.cells[deleted.id]);
      return values ? { ...row, cells: { ...row.cells, [deleted.id]: values } } : row;
    }) };
    const trashed = await databasePropertyTrashRelationCells(db, source, deleted.deletionId, deleted.id, incomingRowIds);
    const trashRelationCells = trashed.flatMap((row) => {
      const values = select(row.rowId, row.values);
      return values && !equal(values, row.values) ? [{ ...row, values }] : [];
    });
    const plans = new Map([[source.id, { page: source, previous, data }]]);
    if (!sameDatabase) plans.set(target.id, { page: target, previous: other, data: peerData });
    const staged = new Map([...plans].map(([id, { data }]) => [id, data]));
    await validateReferences(db, actorId, source, data, previous.data, data.rows, staged, new Set([deleted.id]));
    if (await commitDatabaseReciprocalWrites(c, plans, source.id, {
      reciprocalSchemaWrite: true, restoredProperty: { ...restoredProperty, trashRelationCells }, editorId: actorId,
    }))
      return data;
    return;
  }
  const opposite = target && !inverse && await deletedDatabaseProperty(db, target, reciprocalArchive!.deletionId);
  const pending = opposite && opposite.id === inverseId && opposite.archive.property.relation?.databaseId === source.id &&
    opposite.archive.property.relation.inversePropertyId === deleted.id &&
    opposite.archive.reciprocalArchive?.databaseCreatedAt === source.createdAt &&
    opposite.archive.reciprocalArchive.deletionId === deleted.deletionId;
  const { inversePropertyId: _inverse, inverseArchiveId: _archive, ...detached } = relation;
  const restoredRelation = pending ? { ...detached, inversePropertyId: inverseId, inverseArchiveId: opposite.deletionId } : detached;
  const data = restoreDatabaseProperty(previous.data, { ...deleted.archive, property: { ...property, relation: restoredRelation } });
  await validateReferences(db, actorId, source, data, previous.data, data.rows, undefined, new Set([deleted.id]));
  if (await commit(db, source, previous, data, [], true, undefined, workspaceActivityActor(c.get('user')), {
    reciprocalSchemaWrite: true, restoredProperty, editorId: actorId,
    ...(pending && target && other && { restorePeer: { page: target, raw: other.raw, deletionId: opposite.deletionId } }),
  })) return data;
}

databaseRouter.post('/:id/deleted-properties/:deletionId/restore', async (c) => {
  try {
    const deletionId = c.req.param('deletionId');
    if (!isPropertyDeletionId(deletionId)) return deny('Deleted property not found', 404);
    const actorId = c.get('userId');
    const db = c.env.DB;
    for (let attempt = 0; attempt < 8; attempt++) {
      const page = await allowedPropertyArchive(c);
      const old = await stored(db, page);
      if (structureLockedFor(old.data, actorId)) throw new DatabaseStructureLockedError();
      const deleted = await deletedDatabaseProperty(db, page, deletionId);
      if (!deleted) return deny('Deleted property not found', 404);
      if (old.data.schema.properties.some(({ id }) => id === deleted.id))
        return deny('A property with this identifier already exists', 409);
      if (deleted.archive.reciprocalArchive && deleted.archive.property.relation?.inversePropertyId) {
        const restored = await restoreArchivedDatabaseRelation(c, page, old, deleted);
        if (!restored) continue;
        c.header('ETag', `"db-${restored.revision}"`);
        return c.json(await decorate(c, page, restored));
      }
      const next = restoreDatabaseProperty(old.data, deleted.archive);
      await validateReferences(db, actorId, page, next, old.data);
      if (await commit(db, page, old, next, [], true, undefined, workspaceActivityActor(c.get('user')), {
        restoredProperty: { propertyId: deleted.id, deletionId, actorId },
        editorId: actorId,
      })) {
        c.header('ETag', `"db-${next.revision}"`);
        return c.json(await decorate(c, page, next));
      }
    }
    return deny('The database changed repeatedly. Please retry.', 409);
  } catch (error) {
    return errorResponse(c, error);
  }
});

interface ReciprocalArchivePurgeTarget {
  deletionId: string;
  propertyId: string;
  peerId: string;
  peerCreatedAt: number;
  peerPropertyId: string;
  peerDeletionId: string;
}

async function purgeReciprocalPropertyArchives(
  c: Context<AppEnv>, source: Page, previous: Awaited<ReturnType<typeof stored>>,
  targets: ReciprocalArchivePurgeTarget[], deletionIds: string[],
) {
  const db = c.env.DB, actorId = c.get('userId');
  await editableReciprocalDatabase(c, source, source.id);
  const sourceGuard = databaseRelationWriteGuard(source, actorId);
  const checks = [db.prepare(`SELECT CASE WHEN ${sourceGuard.sql} THEN 1 ELSE json('database_property_purge_conflict') END`)
    .bind(...sourceGuard.values)];
  const peers = new Map<string, {
    page: Page; previous: Awaited<ReturnType<typeof stored>>; detachedProperties: Map<string, PurgedInverse>;
  } | undefined>();
  for (const { peerId, peerCreatedAt, deletionId, propertyId, peerPropertyId } of targets) {
    const sameDatabase = peerId === source.id;
    const identity = JSON.stringify([peerId, peerCreatedAt]);
    if (!peers.has(identity)) {
      const page = sameDatabase ? source : await getPage(db, peerId);
      const active = page?.createdAt === peerCreatedAt && page.type === 'database' && !page.wrappedKey &&
        page.workspaceId === source.workspaceId;
      const old = active ? sameDatabase ? previous : await stored(db, page, false) : undefined;
      peers.set(identity, active && old ? { page, previous: old, detachedProperties: new Map() } : undefined);
      if (!sameDatabase) {
        // Even an unchanged peer can become the first restored half during a concurrent purge.
        checks.push(db.prepare(`SELECT CASE WHEN ${old ? 'EXISTS' : 'NOT EXISTS'} (
          SELECT 1 FROM pages_meta peer JOIN page_content body ON body.page_id=peer.id AND body.type='database'
          WHERE peer.id=? AND peer.created_at=? AND peer.workspace_id IS ? AND peer.type='database'
            AND NULLIF(peer.wrapped_key,'') IS NULL ${old ? 'AND body.content=?' : ''}
        ) THEN 1 ELSE json('database_property_purge_peer_changed') END`)
          .bind(peerId, peerCreatedAt, source.workspaceId ?? null, ...(old ? [old.raw] : [])));
      }
    }
    const peer = peers.get(identity);
    const relation = peer?.previous.data.schema.properties.find(({ id }) => id === peerPropertyId)?.relation;
    if (peer && relation?.databaseId === source.id && relation.inversePropertyId === propertyId &&
        relation.inverseArchiveId === deletionId)
      peer.detachedProperties.set(peerPropertyId, {
        propertyId: peerPropertyId, databaseId: source.id, inversePropertyId: propertyId, deletionId,
      });
  }
  const plans = new Map<string, ReciprocalDatabaseWrite>();
  const trashRepairs: D1PreparedStatement[] = [];
  for (const peer of peers.values()) {
    if (!peer?.detachedProperties.size) continue;
    const { page, previous, detachedProperties } = peer;
    await editableReciprocalDatabase(c, source, page.id);
    if (structureLockedFor(previous.data, actorId)) throw new DatabaseStructureLockedError();
    const data = { ...previous.data, revision: previous.data.revision + 1,
      schema: { properties: previous.data.schema.properties.map((property) => {
        if (!detachedProperties.has(property.id)) return property;
        const { inversePropertyId: _inverse, inverseArchiveId: _archive, ...relation } = property.relation!;
        return { ...property, relation };
      }) } };
    plans.set(page.id, { page, previous, data });
    trashRepairs.push(detachPurgedInversesInTrash(db, page, [...detachedProperties.values()]));
  }
  const committed = await commitDatabaseReciprocalWrites(c, plans, source.id, { reciprocalSchemaWrite: true, editorId: actorId }, [], [
    ...checks,
    prepareDeletedPropertiesPurge(db, source, previous.raw, actorId, deletionIds),
    db.prepare("SELECT CASE WHEN changes()=? THEN 1 ELSE json('database_property_purge_conflict') END").bind(deletionIds.length),
    ...trashRepairs,
  ]);
  if (committed) return { success: true, data: plans.get(source.id)?.data };
}

async function purgePropertyArchive(c: Context<AppEnv>, deletionIds: string[], bulk = false) {
  const actorId = c.get('userId');
  const db = c.env.DB;
  for (let attempt = 0; attempt < 8; attempt++) {
    const page = await allowedPropertyArchive(c);
    const old = await stored(db, page, false);
    if (structureLockedFor(old.data, actorId)) throw new DatabaseStructureLockedError();
    const records = await deletedPropertyPurgeTargets(db, page, deletionIds);
    if (records.length !== deletionIds.length)
      return bulk ? deny('Deleted properties changed. Reload the list before deleting.', 409)
        : deny('Deleted property not found', 404);
    const paired = records.filter((record): record is ReciprocalArchivePurgeTarget =>
      typeof record.peerId === 'string' && typeof record.peerCreatedAt === 'number' && Number.isSafeInteger(record.peerCreatedAt) &&
      typeof record.peerPropertyId === 'string' && isPropertyDeletionId(record.peerDeletionId));
    if (paired.length) {
      const purged = await purgeReciprocalPropertyArchives(c, page, old, paired, deletionIds);
      if (purged) return c.json({ success: true, ...(purged.data && { data: await decorate(c, page, purged.data) }) });
    } else if (await purgeDeletedDatabaseProperties(db, page, old.raw, actorId, deletionIds))
      return c.json({ success: true });
  }
  return deny('The database changed repeatedly. Please retry.', 409);
}

databaseRouter.delete('/:id/deleted-properties/:deletionId', async (c) => {
  try {
    const deletionId = c.req.param('deletionId');
    if (!isPropertyDeletionId(deletionId)) return deny('Deleted property not found', 404);
    return await purgePropertyArchive(c, [deletionId]);
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.delete('/:id/deleted-properties', async (c) => {
  try {
    const body = await readBody(c) as { deletionIds?: unknown } | null;
    const ids = body?.deletionIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 10_000 ||
        ids.some((id) => !isPropertyDeletionId(id)) || new Set(ids).size !== ids.length)
      return deny('Invalid deleted property selection');
    return await purgePropertyArchive(c, ids, true);
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.put('/:id', async (c) => {
  try {
    const page = await allowed(c, c.req.param('id'), true);
    const body = await readBody(c);
    const old = await stored(c.env.DB, page);
    const normalized = normalizeDatabase(body, old.data);
    const raw = body as Record<string, unknown>;
    const expected = c.req.header('If-Match')?.replace(/^"db-|"$/g, '') ?? raw.revision ?? 0;
    if (Number(expected) !== old.data.revision)
      deny('The database changed. Reload before replacing it.', 409);
    if (raw.rowLayoutTabs !== undefined && !equal(normalized.rowLayoutTabs, old.data.rowLayoutTabs))
      await preserveUnreadableRowLayoutTabs(c.env.DB, c.get('userId'), page, old.data, normalized);
    const subItemsEnabled = raw.subItemsEnabled === undefined
      ? old.data.subItemsEnabled
      : normalized.subItemsEnabled;
    const dependencies = raw.dependencies === undefined
      ? dependencySettingsForSchema(old.data.dependencies, normalized.schema.properties)
      : normalized.dependencies;
    const rowIds = new Set(normalized.rows.map((row) => row.id));
    if (structureLockedFor(old.data, c.get('userId'))) {
      const previousViews = old.data.views.map((view) => ({
        ...view,
        rowOrder: view.rowOrder?.filter((rowId) => rowIds.has(rowId)),
      }));
      if (
        !equal(normalized.schema, old.data.schema) ||
        !equal(normalized.views, previousViews) ||
        subItemsEnabled !== old.data.subItemsEnabled ||
        !equal(dependencies, old.data.dependencies) ||
        DATABASE_ROW_LAYOUT_FIELDS.some((field) => !equal(normalized[field], old.data[field])) ||
        !equal(normalized.templates, old.data.templates) ||
        normalized.defaultTemplateId !== old.data.defaultTemplateId ||
        normalized.defaultViewId !== old.data.defaultViewId
      ) throw new DatabaseStructureLockedError();
    }
    const previousRows = new Map(old.data.rows.map((row) => [row.id, row]));
    const requestedRows = raw.rows as Array<Record<string, unknown>>;
    for (const [index, row] of normalized.rows.entries()) {
      const oldRow = previousRows.get(row.id);
      if (!oldRow && row.pageId)
        deny('Row page references are assigned by the server');
      if (row.templateRequestHash !== undefined)
        deny('Row creation receipts are assigned by the server');
      if (oldRow?.templateRequestHash) {
        row.templateRequestHash = oldRow.templateRequestHash;
        row.pageId ??= oldRow.pageId;
      }
      if (requestedRows[index]?.pageFullWidth === undefined && oldRow?.pageFullWidth !== undefined)
        row.pageFullWidth = oldRow.pageFullWidth;
      const oldParentId = oldRow?.parentRowId;
      if (!subItemsEnabled && row.parentRowId !== (oldParentId && rowIds.has(oldParentId) ? oldParentId : undefined))
        deny('Sub-items are disabled');
      const previousLinks = oldRow && pruneDependencyLinks(oldRow, rowIds).dependsOn;
      if (requestedRows[index]?.dependsOn === undefined && previousLinks)
        row.dependsOn = previousLinks;
      if (!dependencies && !equal(row.dependsOn, previousLinks))
        deny('Dependencies are disabled');
    }
    if (titleProperty(normalized).id !== titleProperty(old.data).id)
      deny('The title property identifier is immutable');
    const requested = normalizeDatabase({
      ...normalized,
      title: page.title,
      revision: old.data.revision + 1,
      subItemsEnabled,
      views: subItemsEnabled && !old.data.subItemsEnabled
        ? normalized.views.map((view) => withDefaultSubItemFilter(view, true)) : normalized.views,
      dependencies,
      structureLock: old.data.structureLock,
    });
    const plans = await planDatabaseReciprocalWrites(c, [{ page, previous: old, data: requested }]);
    const next = plans.get(page.id)!.data;
    const formOwnerActor = await requiredFormOwner(c, page, old.data, next);
    const reciprocal = plans.size > 1 || next !== requested;
    if (reciprocal) await validateDatabaseReciprocalWrites(c.env.DB, c.get('userId'), plans);
    else await validateReferences(c.env.DB, c.get('userId'), page, next, old.data);
    const options = { editorId: c.get('sessionId') ? c.get('userId') : undefined, trackRowEdits: true, formOwnerActor };
    const committed = reciprocal ? await commitDatabaseReciprocalWrites(c, plans, page.id, options)
      : await commit(c.env.DB, page, old, next, [], true, undefined, workspaceActivityActor(c.get('user')), options);
    if (!committed)
      deny('The database changed. Reload before replacing it.', 409);
    return c.json({ success: true, revision: next.revision });
  } catch (error) {
    return errorResponse(c, error);
  }
});
databaseRouter.post('/:id/rows/move', async (c) => {
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  const workspace = c.get('workspaceId');
  try {
    const request = parseDatabaseRowMove(await readBody(c));
    if (!workspace || !request) return c.json({ error: t('api.invalidLibraryMove') }, 400);
    return c.json(await moveDatabaseRows(c.env.DB, workspace, c.get('user'), c.req.param('id'), request));
  } catch (error) {
    if (!(error instanceof DatabaseRowMoveError)) return errorResponse(c, error);
    switch (error.code) {
      case 'forbidden': return c.json({ error: t('errors.forbidden') }, 403);
      case 'notFound': return c.json({ error: t('errors.notFound') }, 404);
      case 'destinationUnavailable': return c.json({ error: t('api.libraryMoveDestinationUnavailable'), code: error.code }, 404);
      case 'rowStructure': return c.json({ error: t('api.databaseRowMoveStructure'), code: error.code }, 409);
      case 'reciprocalRelation': return c.json({ error: t('api.databaseReciprocalMoveUnsupported'), code: error.code }, 409);
      case 'moveChanged': return c.json({ error: t('api.libraryMoveDatabaseChanged'), code: error.code }, 409);
      case 'databaseCapacity': return c.json({ error: t('api.libraryMoveDatabaseCapacity'), code: error.code }, 409);
      case 'propertyLoss': return c.json({ error: t('api.databaseRowMovePropertyLoss'), code: error.code,
        properties: error.properties!, confirmation: error.confirmation!, ...(error.structure && { structure: error.structure }) }, 409);
    }
  }
});

databaseRouter.post('/:id/rows/move/undo', async (c) => {
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  const workspace = c.get('workspaceId');
  try {
    const body = await readBody(c) as { undoId?: unknown };
    if (!workspace || typeof body?.undoId !== 'string' ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(body.undoId))
      return c.json({ error: t('api.invalidLibraryMove') }, 400);
    return c.json(await undoDatabaseRowMove(c.env.DB, workspace, c.get('user'), c.req.param('id'), body.undoId));
  } catch (error) {
    if (!(error instanceof DatabaseRowMoveError)) return errorResponse(c, error);
    if (error.code === 'forbidden') return c.json({ error: t('errors.forbidden') }, 403);
    if (error.code === 'notFound') return c.json({ error: t('errors.notFound') }, 404);
    return c.json({ error: t('api.databaseRowMoveUndoChanged'), code: 'moveChanged' }, 409);
  }
});

databaseRouter.post('/:id/rows/move/redo', async (c) => {
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  const workspace = c.get('workspaceId');
  try {
    const body = await readBody(c) as { redoId?: unknown };
    if (!workspace || typeof body?.redoId !== 'string' ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(body.redoId))
      return c.json({ error: t('api.invalidLibraryMove') }, 400);
    return c.json(await redoDatabaseRowMove(c.env.DB, workspace, c.get('user'), c.req.param('id'), body.redoId));
  } catch (error) {
    if (!(error instanceof DatabaseRowMoveError)) return errorResponse(c, error);
    if (error.code === 'forbidden') return c.json({ error: t('errors.forbidden') }, 403);
    if (error.code === 'notFound') return c.json({ error: t('errors.notFound') }, 404);
    return c.json({ error: t('api.databaseRowMoveRedoChanged'), code: 'moveChanged' }, 409);
  }
});

databaseRouter.post('/:id/row', async (c) => {
  try {
    const body = (await readBody(c)) as {
      cells?: DbRow['cells'];
      parentRowId?: string;
      dependsOn?: string[];
      templateId?: string | null;
      viewId?: string;
    };
    const now = new Date().toISOString(),
      row: DbRow = {
        id: newId(),
        cells: body?.cells ?? {},
        createdAt: now,
        updatedAt: now,
        parentRowId: body?.parentRowId,
        dependsOn: body?.dependsOn,
      };
    const result = await mutate(c, {
      type: 'row.add', row, templateId: body?.templateId, viewId: body?.viewId,
    });
    return c.json({
      success: true,
      row: projectTemplateRow(result.data.rows.find((entry) => entry.id === row.id)!),
      revision: result.data.revision,
    });
  } catch (error) {
    return errorResponse(c, error);
  }
});
databaseRouter.put('/:id/row/:rowId', async (c) => {
  try {
    const body = (await readBody(c)) as { cells?: DbRow['cells']; historyId?: string };
    const result = await mutate(c, {
      type: 'row.update',
      id: c.req.param('rowId'),
      cells: body?.cells ?? {},
      historyId: body?.historyId,
    });
    return c.json({
      success: true,
      row: projectTemplateRow(result.data.rows.find((row) => row.id === c.req.param('rowId'))!),
      revision: result.data.revision,
      ...(result.rowHistory && { rowHistory: result.rowHistory }),
    });
  } catch (error) {
    return errorResponse(c, error);
  }
});
function parseRelationCreateRequest(raw: unknown): DbRelationCreateRequest {
  const body = raw as Partial<DbRelationCreateRequest> | null;
  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  if (!title || title.length > 1000) return deny('Enter a title between 1 and 1000 characters');
  if (!Array.isArray(body?.expectedSelection) || body.expectedSelection.length > 10000)
    return deny('Invalid relation selection');
  const expectedSelection = body.expectedSelection.map(normalizeDatabaseHistoryId);
  if (new Set(expectedSelection).size !== expectedSelection.length) return deny('Invalid relation selection');
  return { title, requestId: normalizeDatabaseHistoryId(body.requestId),
    expectedTargetId: normalizeDatabaseHistoryId(body.expectedTargetId), expectedSelection };
}

async function createDatabaseRelationRow(
  c: Context<AppEnv>, sourceId: string, sourceRowId: string, propertyId: string, request: DbRelationCreateRequest,
) {
  const db = c.env.DB, actorId = c.get('userId');
  const { title, expectedTargetId, expectedSelection, requestId } = request;
  const requestHash = await requestFingerprint(JSON.stringify([sourceRowId, propertyId, expectedTargetId, expectedSelection, title]));
  const rowId = crypto.randomUUID();
  const now = new Date();
  const stamp = now.toISOString();
  const activity = workspaceActivityActor(c.get('user'));
  let sourceGeneration: number | undefined;
  let targetGeneration: number | undefined;
  let sourceRowCreatedAt: string | undefined;
  for (let attempt = 0; attempt < 8; attempt++) {
    const source = await allowed(c, sourceId, true);
    sourceGeneration ??= source.createdAt;
    if (source.createdAt !== sourceGeneration) return deny('The source database changed', 409);
    if (!relationCreateWorkspaceMatches(c, source) || !await canCreateDatabaseRelation(db, source, actorId))
      return deny('The source database is not editable', 403);
    const old = await stored(db, source);
    const receipt = await databaseRelationCreateReceipt(db, source, requestId);
    if (receipt && (receipt.actor_id !== actorId || receipt.request_hash !== requestHash))
      return deny('This relation creation request was already used', 409);

    const row = old.data.rows.find(({ id }) => id === sourceRowId);
    const relation = old.data.schema.properties.find(({ id }) => id === propertyId)?.relation;
    if (!receipt) {
      if (!row) return deny('Row not found', 404);
      sourceRowCreatedAt ??= row.createdAt;
      if (row.createdAt !== sourceRowCreatedAt) return deny('The source row changed', 409);
      const previous = row.cells[propertyId] ?? [];
      if (relation?.databaseId !== expectedTargetId || !equal(previous, expectedSelection))
        return deny('The relation changed. Reopen the picker and try again.', 409);
      if (!await canLinkCreatedRelationToRow(db, source, row.pageId)) return deny('The source row is not active', 409);
    }

    const target = expectedTargetId === source.id ? source : await getPage(db, expectedTargetId);
    if (!target || target.workspaceId !== source.workspaceId || !await canCreateDatabaseRelation(db, target, actorId))
      return deny('The related database is not editable', 403);
    targetGeneration ??= target.createdAt;
    if (target.createdAt !== targetGeneration) return deny('The related database changed', 409);
    const selfRelation = target.id === source.id;
    const oldTarget = selfRelation ? old : await stored(db, target);
    if (receipt) {
      const created = oldTarget.data.rows.find(({ id, createdAt }) => id === receipt.row_id && createdAt === receipt.row_created_at);
      if (receipt.target_id !== target.id || receipt.target_created_at !== target.createdAt || !created ||
          !await canLinkCreatedRelationToRow(db, target, created.pageId)) return deny('The created page is no longer available', 409);
      return { source, data: old.data, rowId: receipt.row_id };
    }

    const nextTarget = applyDatabaseMutation(oldTarget.data, {
      type: 'row.add', row: { id: rowId, cells: { [titleProperty(oldTarget.data).id]: title }, createdAt: stamp, updatedAt: stamp },
      templateId: null,
    }, actorId, now);
    const nextSource = applyDatabaseMutation(selfRelation ? nextTarget : old.data, {
      type: 'row.update', id: sourceRowId,
      cells: { [propertyId]: relation?.limit === 1 ? [rowId] : [...expectedSelection, rowId] },
    }, actorId, now);
    if (selfRelation) nextSource.revision = old.data.revision + 1;
    const created = nextTarget.rows.find(({ id }) => id === rowId)!;
    const plans = await planDatabaseReciprocalWrites(c, [
      { page: source, previous: old, data: nextSource },
      ...(!selfRelation ? [{ page: target, previous: oldTarget, data: nextTarget }] : []),
    ], now);
    const plannedSource = plans.get(source.id)!.data;
    const edited = plannedSource.rows.find(({ id }) => id === sourceRowId)!;
    await validateReferences(db, actorId, source, plannedSource, old.data, [edited],
      new Map([...plans].map(([id, plan]) => [id, plan.data])));

    const options = { bulkActorId: actorId, editorId: actorId, trackRowEdits: true };
    const writes = [];
    for (const { page, previous, data } of plans.values()) {
      const write = await prepareDatabaseCommit(db, page, previous, data, [], true, undefined, activity, options);
      writes.push({ ...write, id: page.id });
    }
    try {
      await db.batch([...writes.flatMap(({ statements }) => statements), checkedRelationCreateReceipt(db, source, target, created,
        { actorId, requestId, requestHash, sourceRowPageId: row?.pageId,
          relatedPages: [...plans.values()].map(({ page }) => page) }, writes)]);
    } catch (error) {
      if (isDatabaseRelationCreateConflict(error)) continue;
      throw error;
    }
    return { source, data: plannedSource, rowId };
  }
  return deny('The databases changed repeatedly. Please retry.', 409);
}

databaseRouter.post('/:id/row/:rowId/relation/:propertyId/create', async (c) => {
  if (!c.get('sessionId')) return c.json({ error: 'Sign in to create a related page' }, 401);
  try {
    const request = parseRelationCreateRequest(await readBody(c));
    const result = await createDatabaseRelationRow(c, c.req.param('id'), normalizeDatabaseHistoryId(c.req.param('rowId')),
      normalizeDatabaseHistoryId(c.req.param('propertyId')), request);
    return c.json<DbRelationCreateResult>({ data: await decorate(c, result.source, result.data), rowId: result.rowId });
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.delete('/:id/row/:rowId', async (c) => {
  try {
    const result = await mutate(c, { type: 'row.delete', id: c.req.param('rowId') });
    return c.json({ success: true, revision: result.data.revision });
  } catch (error) {
    return errorResponse(c, error);
  }
});
async function openDatabaseRowPage(
  c: Context<AppEnv>, databaseId: string, rowId: string, shortLink?: { value: string; workspaceId: string | null },
) {
  const db = c.env.DB;
  const actor = c.get('userId');
  const missing = () => deny('Row not found', 404);
  for (let attempt = 0; attempt < 8; attempt++) {
    const page = shortLink ? await getPage(db, databaseId) : await allowed(c, databaseId);
    if (!page) return missing();
    if (shortLink && (page.type !== 'database' || page.wrappedKey || page.workspaceId !== shortLink.workspaceId ||
      !(await pagePermission(db, actor, page, false)))) return missing();
    const old = await stored(db, page);
    const row = old.data.rows.find((entry) => entry.id === rowId);
    if (!row) return missing();
    if (shortLink) {
      const property = old.data.schema.properties.find(({ type }) => type === 'unique_id');
      if (!property || databaseUniqueId(property, row) !== shortLink.value) return missing();
    }
    if (row.pageId) {
      const child = await getPage(db, row.pageId);
      if (!child) return shortLink ? missing() : deny('The row page is in the trash. Restore it before opening.', 409);
      if (child.parentId !== page.id || child.workspaceId !== page.workspaceId || child.type !== 'doc' ||
        !(await pagePermission(db, actor, child, !shortLink))) {
        return shortLink ? missing() : deny('Row page is not accessible', 403);
      }
      return c.json({ pageId: child.id });
    }
    const next = normalizeDatabase(old.data);
    const nextRow = next.rows.find((entry) => entry.id === row.id)!;
    nextRow.pageId = newId();
    next.revision++;
    if (await commit(db, page, old, next, [{ pageId: nextRow.pageId, row: nextRow, content: '' }],
      false, undefined, undefined, { materializingActorId: actor, materializingWithoutLinkAccess: !!shortLink },
    )) return c.json({ pageId: nextRow.pageId });
  }
  return deny('The database changed repeatedly. Please retry.', 409);
}

databaseRouter.get('/:id/row/:rowId/page', async (c) => {
  try {
    return await openDatabaseRowPage(c, c.req.param('id'), c.req.param('rowId'));
  } catch (error) {
    return errorResponse(c, error);
  }
});

databaseRouter.post('/unique-id/:value/open', async (c) => {
  try {
    const id = parseDatabaseUniqueId(c.req.param('value'));
    if (!id || !c.get('sessionId')) return deny('Row not found', 404);
    const activeWorkspace = c.get('workspaceId');
    // Guessed IDs must never reveal a page that requires its unlisted URL.
    const matches = (workspace?: string) => c.env.DB.prepare(`
      WITH request(actor) AS (VALUES (?))
      SELECT source.id AS databaseId, source.workspace_id AS workspaceId, item.value ->> '$.id' AS rowId
      FROM request CROSS JOIN pages_meta source
      JOIN page_content body ON body.page_id=source.id AND body.type='database'
      JOIN json_each(CASE WHEN json_valid(body.content) THEN body.content END, '$.rows') item
      LEFT JOIN pages_meta child ON child.id=(CASE WHEN item.type='object' THEN item.value ->> '$.pageId' END)
      WHERE source.type='database' AND NULLIF(source.wrapped_key,'') IS NULL
        AND source.scope IN ('personal','team')
        ${workspace ? 'AND source.workspace_id=?' : ''}
        AND item.type='object'
        AND item.value ->> '$.uniqueNumber'=?
        AND EXISTS (
          SELECT 1 FROM json_each(body.content, '$.schema.properties') property
          WHERE property.type='object' AND property.value ->> '$.type'='unique_id'
            AND property.value ->> '$.uniqueIdPrefix'=?
        )
        AND (${pagePermissionRankQuery(false, 'source.id', 'request.actor')})>=1
        AND (item.value ->> '$.pageId' IS NULL OR (
          child.type='doc' AND child.parent_id=source.id AND child.workspace_id IS source.workspace_id
          AND child.scope IN ('personal','team')
          AND (${pagePermissionRankQuery(false, 'child.id', 'request.actor')})>=1
        ))
      LIMIT 2
    `).bind(c.get('userId'), ...(workspace ? [workspace] : []), id.number, id.prefix)
      .all<{ databaseId: string; rowId: string; workspaceId: string | null }>();
    let rows = await matches(activeWorkspace);
    if (!rows.results.length && activeWorkspace) rows = await matches();
    if (!rows.results.length) return deny('Row not found', 404);
    if (rows.results.length > 1)
      return c.json({ error: 'Multiple pages have this ID', code: 'ambiguous_database_id' }, 409);
    const { databaseId, rowId, workspaceId } = rows.results[0]!;
    return await openDatabaseRowPage(c, databaseId, rowId, { value: `${id.prefix}-${id.number}`, workspaceId });
  } catch (error) {
    return errorResponse(c, error);
  }
});
