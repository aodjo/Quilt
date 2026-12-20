import { getPreferredLocale } from '../i18n/locale';
import { databaseReaderCalendarHeaders } from './databaseCalendar';
import type { DatabaseBlockMode } from '../../../worker/src/lib/database-block';
import type { CommentTextAnchor } from '../../../worker/src/lib/comment-text-anchor';
import type { DatabaseFeedReaction, DbConditionalColorOperation, DbConditionalColorRule, DbFormAudience, DbFormEmailPreference, DbFormReference, DbFormResponseSchema, DbFormSharing,
  DbFormSubmissionAccess, DbFormSubmissionPage, DbFormSubmitResult, DbLinkedPropertyOperation, DbPlace } from '../../../worker/src/lib/database-types';
import type { TrashListItem as TrashItem, TrashPreview } from '../../../worker/src/lib/trash-types';
import type { PageArchiveStatus } from '../../../worker/src/lib/page-archive-types';
import type { AccountPageViewMode, PageAnalytics, PageAnalyticsPeriod, PageViewMode, PageViewPreference,
  WorkspacePageAnalyticsPolicy } from '../../../worker/src/lib/page-analytics-types';
import type { SearchContentStatus } from '../../../worker/src/lib/search-content-status';
import type { ConversionGuard, LibraryResult, LibraryPreferences, LibraryTrashResult } from '../../../worker/src/lib/library-types';
import type { LibraryMoveDestination, LibraryMoveRequest, LibraryMoveResult, LibraryNestedMoveHistoryRequest,
  LibraryNestedMoveHistoryResult, LibraryRowImportHistoryRequest } from '../../../worker/src/lib/library-move-types';
import type { WorkspaceCopyRequest, WorkspaceCopyResult } from '../../../worker/src/lib/workspace-copy-types';
import type { DatabaseRowMoveRequest, DatabaseRowMoveResult, DatabaseRowMoveUndoResult } from '../../../worker/src/lib/database-row-move-types';
import type { SidebarChange, SidebarLayout } from '../../../worker/src/lib/sidebar-types';
import type { WorkspaceContentFacets, WorkspaceContentFilters, WorkspaceContentManagementDetail, WorkspaceContentManagementRequest,
  WorkspaceContentManagementStatus, WorkspaceContentPermissions, WorkspaceContentRestoreResult, WorkspaceContentResults,
  WorkspaceContentStatus, WorkspaceRestoreDestination } from '../../../worker/src/lib/workspace-content-types';
export type { CommentTextAnchor, CommentTextRange } from '../../../worker/src/lib/comment-text-anchor';
export type { DatabaseFeedReaction };
export type { TrashItem, TrashPreview };
export type { PageArchiveStatus };
export type { AccountPageViewMode, PageAnalytics, PageAnalyticsPeriod, PageViewMode, PageViewPreference };
export type { DatabaseRowMoveResult };
export type { WorkspaceCopyResult };
export type { WorkspaceArchivedContentItem, WorkspaceContentAudience, WorkspaceContentFacets, WorkspaceContentFilters,
  WorkspaceContentItem, WorkspaceContentManagementChange, WorkspaceContentManagementDetail, WorkspaceContentManagementStatus,
  WorkspaceContentPermissions, WorkspaceContentStatus, WorkspaceRestoreDestination }
  from '../../../worker/src/lib/workspace-content-types';

const BASE = '/api';
const contentRevisions = new Map<string, string>();
export class ApiError extends Error {
  readonly status: number;
  readonly details?: unknown;
  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
let selectedWorkspaceId: string | null = null;
let selectedLinkPageId: string | null = null;
export function setLinkPageId(id: string | null) {
  selectedLinkPageId = id;
}
export function setWorkspaceId(id: string | null) {
  selectedWorkspaceId = id;
}
export function getWorkspaceId() {
  return selectedWorkspaceId;
}

async function requestResponse(url: string, options?: RequestInit): Promise<Response> {
  const locale = getPreferredLocale();
  const headers = new Headers(options?.headers || undefined);
  if (options?.credentials !== 'omit' && selectedWorkspaceId && !headers.has('X-Workspace-Id'))
    headers.set('X-Workspace-Id', selectedWorkspaceId);
  if (options?.credentials !== 'omit' && selectedLinkPageId && !headers.has('X-Link-Page-Id'))
    headers.set('X-Link-Page-Id', selectedLinkPageId);
  headers.set('x-app-locale', locale);
  if (!headers.has('accept-language')) {
    headers.set('accept-language', locale);
  }

  const res = await fetch(url, { credentials: 'include', ...options, headers });
  if (res.status === 401) {
    const body = await res.json().catch(() => ({}));
    const message = body.error || 'Unauthorized';
    const isLoginRequest = url.includes('/auth/login');
    const isOnLoginPage = typeof window !== 'undefined' && window.location.pathname === '/login';
    if (!isLoginRequest && !isOnLoginPage && options?.credentials !== 'omit' && !headers.has('X-Link-Page-Id')) {
      window.location.href = '/login';
    }
    throw new ApiError(message, res.status);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    if (
      res.status === 403 &&
      body.code === 'workspace_access_revoked' &&
      typeof window !== 'undefined'
    )
      window.dispatchEvent(new Event('quilt:workspace-revoked'));
    throw new ApiError(body.error || `HTTP ${res.status}`, res.status, body);
  }
  return res;
}

async function request<T>(url: string, options?: RequestInit, trackPageRevision = true): Promise<T> {
  const res = await requestResponse(url, options);
  const pageMatch = /^\/api\/pages\/([^/]+)(?:\/content)?$/.exec(url);
  if (trackPageRevision && pageMatch && res.headers.get('ETag'))
    contentRevisions.set(pageMatch[1], res.headers.get('ETag')!);
  return res.json();
}

// ── Types ──

export interface User {
  id: string;
  username: string;
  name: string;
  profileImage: string;
  email: string | null;
  createdAt: number;
  updatedAt: number;
}

export type InboxStatus = 'active' | 'unread' | 'archived';
export type InboxKind = 'all' | 'discussion' | 'mention' | 'access';
export type InboxBulkAction = 'archiveRead' | 'archiveAll' | 'markAllRead';

interface InboxItemBase {
  id: string;
  pageId: string;
  pageTitle: string;
  authorName: string;
  createdAt: number;
  read: boolean;
  archived: boolean;
}

export type InboxRequestStatus = 'pending' | 'approved' | 'declined';
export type InboxRequestPermission = 'view' | 'comment' | 'edit';
export type InboxRequestDecision = { decision: 'approve'; permission: InboxRequestPermission } | { decision: 'decline' };

export type InboxItem = InboxItemBase & (
  | { kind: 'mention' | 'reply' | 'comment' | 'reaction'; rootId: string; commentId: string; text: string; emoji?: string }
  | { kind: 'pageShare'; rootId: null; commentId: null; text: string | null }
  | { kind: 'pageEditAccessGranted'; rootId: null; commentId: null; text: null }
  | { kind: 'buttonNotification'; rowId: string; rootId: null; commentId: null; text: string }
  | {
      kind: 'personAssigned';
      rowId: string;
      propertyId: string;
      rowTitle?: string;
      propertyName?: string;
      rootId: null;
      commentId: null;
      text: null;
    }
  | {
      kind: 'pageAccessRequest';
      rootId: null;
      commentId: null;
      text: string | null;
      requestId: string;
      requestStatus: InboxRequestStatus;
      requestedPermission?: 'edit';
    }
);

export type InboxUpdate = Partial<Pick<InboxItem, 'read' | 'archived'>>;

export interface InboxResult {
  items: InboxItem[];
  unreadCount: number;
  nextCursor?: string | null;
  asOf?: string | null;
}

export interface WorkspaceUpdate {
  id: string;
  pageId: string;
  pageTitle: string;
  kind: 'pageCreated' | 'pageEdited' | 'databaseEdited' | 'commentPosted' | 'pageMoved' | 'pageSharingChanged';
  authorName: string;
  createdAt: number;
  commentId?: string;
  rootId?: string;
}

export interface WorkspaceUpdatesResult {
  items: WorkspaceUpdate[];
  nextCursor: string | null;
  unreadCount: number;
}
export interface AdminUser {
  id: string;
  username: string;
  name: string;
  profileImage: string;
  email: string;
  /** False until this person has actually signed in with Google. */
  activated: boolean;
  hasPassword?: boolean;
  createdAt: number;
  updatedAt: number;
  isDefaultAdmin: boolean;
}

export interface AdminOverview {
  counts: {
    users: number;
    teams: number;
    pendingInvites: number;
    configuredProviders: number;
  };
  admin: AdminUser;
}

export interface AdminTeamMember {
  id: string;
  username: string;
  name: string;
}

export interface AdminTeam {
  isDefault?: boolean;
  id: string;
  name: string;
  ownerId: string | null;
  ownerUsername: string;
  members: string[];
  memberDetails: AdminTeamMember[];
  createdAt: number;
  updatedAt: number;
}

export interface AdminAiProvider {
  provider: string;
  configured: boolean;
  masked: string;
}

export interface LoginBranding {
  logo: string;
  title: string;
  description: string;
}

export interface Page {
  workspaceId?: string | null;
  wrappedKey?: string | null;
  archive?: PageArchiveStatus | null;
  archived?: boolean;
  rowMoveDestination?: 'ownedSource' | 'retiredPrimary';
  id: string;
  title: string;
  parentId: string | null;
  type: 'doc' | 'database';
  icon: string;
  cover: string;
  permission?: PagePermission;
  scope: 'personal' | 'team';
  ownerId: string | null;
  teamId: string | null;
  order: number;
  createdAt: number;
  updatedAt: number;
}

export interface TreeNode extends Page {
  children: TreeNode[];
}

export interface Team {
  workspaceId?: string | null;
  isDefault?: boolean;
  id: string;
  name: string;
  ownerId: string;
  members: string[];
  createdAt: number;
  updatedAt: number;
}

export interface TeamDetail extends Team {
  memberDetails: { id: string; username: string }[];
}

export interface Invite {
  id: string;
  teamId: string;
  username: string;
  invitedBy: string;
  status: string;
  createdAt: number;
  teamName: string;
}

export interface HistoryVersion {
  filename: string;
  date: string;
  createdAt: number;
}

export interface DocumentHistoryData {
  versions: HistoryVersion[];
  updatedAt: number;
  contentUpdatedAt?: number;
}

export interface Reaction {
  emoji: string;
  userId: string;
  userName: string;
}

export interface Comment {
  id: string;
  text: string;
  authorName: string;
  authorId: string;
  createdAt: number;
  parentId: string | null;
  blockId?: string;
  propertyId?: string;
  textAnchor?: CommentTextAnchor;
  resolved: boolean;
  unread?: boolean;
  muted?: boolean;
  editedAt?: number;
  reactions: Reaction[];
}

import type {
  DbData,
  DbDeletedProperty,
  DbRow,
  DbValue,
  DbMutation,
  DbRelationCreateRequest,
  DbRelationCreateResult,
  DbRowHistoryResult,
  DbViewRowOrderMutation,
  DbView,
} from '../../../worker/src/lib/database-types';
export type {
  DbData,
  DbDeletedProperty,
  DbRow,
  DbProperty,
  DbValue,
  DbMutation,
  DbRelationCreateRequest,
  DbView,
  DbFilter,
  DbSort,
  DbOption,
  DbAggregation,
  DbViewAggregation,
  DbPropertyType,
} from '../../../worker/src/lib/database-types';

// ── Auth ──

/** Resolve the current account for either login method. */
export function fetchMe() {
  return request<{ user: User | null; isAdmin?: boolean }>(`${BASE}/auth/me`).then((data) => {
    // Only an account identifier is shared between tabs, never credentials.
    if (typeof window !== 'undefined')
      try {
        localStorage.setItem('quilt.active-account', data.user?.id ?? '');
      } catch {
        /* Storage may be unavailable. */
      }
    return data;
  });
}

export interface BrowserAccount {
  user: User;
  active: boolean;
  workspaces: Workspace[];
}
export function fetchBrowserAccounts() {
  return request<{ accounts: BrowserAccount[]; canAddAccount: boolean; local?: boolean }>(`${BASE}/auth/accounts`);
}
export function switchBrowserAccount(userId: string, workspaceId?: string) {
  return request(`${BASE}/auth/accounts/switch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, workspaceId }),
  });
}
export function logoutBrowserAccount(userId: string) {
  return request(`${BASE}/auth/accounts/logout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
}
export function logoutAllBrowserAccounts() {
  return request(`${BASE}/auth/logout-all`, { method: 'POST' });
}

export function fetchLoginBranding() {
  return request<{ branding: LoginBranding }>(`${BASE}/auth/login-branding`);
}

/**
 * Reports which single sign-on providers are actually usable.
 *
 * Google is only true when the server has both OAuth secrets configured, so
 * the login page never offers a button that would dead-end.
 *
 * `clientId` is the same public OAuth client id the authorize URL carries. The
 * browser needs it to request a Drive app-folder token directly, without the
 * Worker in the middle — see lib/crypto/drive.ts for why that matters.
 */
export function fetchSsoStatus() {
  return request<{ google: boolean; clientId: string; local?: boolean; setup?: boolean;
    callbackUrl?: string; adminEmailConfigured?: boolean; setupClientId?: string; }>(`${BASE}/auth/sso-status`);
}

/**
 * Where the Google sign-in button navigates.
 *
 * This is a full page navigation rather than a fetch: the OAuth flow redirects
 * to Google and back, which XHR cannot follow.
 */
export const GOOGLE_SIGN_IN_URL = `${BASE}/auth/google`;

export function updateProfile(fields: { username?: string; name?: string; profileImage?: string }) {
  return request<{ user: User }>(`${BASE}/auth/profile`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  });
}

export function uploadFile(file: File, purpose?: 'profile' | 'branding') {
  const form = new FormData();
  form.append('file', file);
  if (purpose) form.append('purpose', purpose);
  return request<{ url: string }>(`${BASE}/upload`, {
    method: 'POST',
    body: form,
  });
}

export function logout() {
  return request<{ success: boolean }>(`${BASE}/auth/logout`, { method: 'POST' });
}

export function serverUpdate(version?: string, signal?: AbortSignal, background = false) {
  return request<import('../../../worker/src/lib/server-update').UpdateStatus>(
    `${BASE}/auth/admin/server-update${background ? '?background=1' : ''}`, {
      cache: 'no-store', signal,
      ...(version && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version }) }),
    },
  );
}

export function fetchAdminOverview() {
  return request<AdminOverview>(`${BASE}/auth/admin/overview`);
}

export function fetchAdminUsers() {
  return request<{ users: AdminUser[] }>(`${BASE}/auth/admin/users`);
}

/** Google invitations use email only. Local accounts require a temporary password. */
export function createAdminUser(payload: { email: string; name?: string; password?: string }) {
  return request<{ user: AdminUser }>(`${BASE}/auth/admin/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function deleteAdminUser(userId: string) {
  return request<{ success: boolean }>(`${BASE}/auth/admin/users/${userId}`, {
    method: 'DELETE',
  });
}

export function fetchAdminTeams() {
  return request<{ teams: AdminTeam[] }>(`${BASE}/auth/admin/teams`);
}

export function createAdminTeam(payload: { name: string; ownerId: string }) {
  return request<{ team: AdminTeam }>(`${BASE}/auth/admin/teams`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function addAdminTeamMember(teamId: string, userId: string) {
  return request<{ team: AdminTeam }>(`${BASE}/auth/admin/teams/${teamId}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
}

export function deleteAdminTeam(teamId: string) {
  return request<{ success: boolean }>(`${BASE}/auth/admin/teams/${teamId}`, {
    method: 'DELETE',
  });
}

export function fetchAdminAiKeys() {
  return request<{ providers: AdminAiProvider[] }>(`${BASE}/auth/admin/ai-keys`);
}

export function setAdminAiKey(provider: string, key: string) {
  return request<{ success: boolean }>(`${BASE}/auth/admin/ai-keys/${provider}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
  });
}

export function deleteAdminAiKey(provider: string) {
  return request<{ success: boolean }>(`${BASE}/auth/admin/ai-keys/${provider}`, {
    method: 'DELETE',
  });
}

export function setAdminLoginBranding(payload: LoginBranding) {
  return request<{ branding: LoginBranding }>(`${BASE}/auth/admin/login-branding`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

// ── Encryption keys ──

/**
 * A user's key material as the server holds it.
 *
 * Every field is produced and consumed in the browser. The server stores these
 * and hands them back; it cannot use them for anything. Mirrors
 * StoredKeyMaterial in lib/crypto/keys.ts.
 */
export interface StoredKeyMaterial {
  wrappedPrivateKey: string;
  publicKey: string;
}

/** How a wrapper's key-encrypting key is derived. Mirrors the crypto layer. */
export type WrapperMethod = 'passkey' | 'drive' | 'recovery-key';

/** One registered way to unlock this account's vault. */
export interface VaultWrapper {
  id: string;
  method: WrapperMethod;
  wrappedKey: string;
  metadata: Record<string, unknown>;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** A wrapper as the client submits it. The server assigns the id. */
export interface NewVaultWrapper {
  method: WrapperMethod;
  wrappedKey: string;
  metadata: Record<string, unknown>;
  label: string;
}

/** Reads this account's key material. Null means no vault has been set up yet. */
export function fetchKeyMaterial() {
  return request<{ keys: StoredKeyMaterial | null }>(`${BASE}/keys`);
}

/**
 * Stores key material and its first unlock method.
 *
 * Both in one call, because a vault with no way to open it is unrecoverable.
 * Create-only on the server: it answers 409 rather than overwriting, because
 * replacing the sharing identity would orphan every page shared with this
 * account.
 */
export function createKeyMaterial(payload: StoredKeyMaterial & { wrapper: NewVaultWrapper }) {
  return request<{ success: boolean }>(`${BASE}/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/** Every way this account can unlock its vault. */
export function fetchVaultWrappers() {
  return request<{ wrappers: VaultWrapper[] }>(`${BASE}/keys/wrappers`);
}

/** Registers another way in. Notes are not re-encrypted; the vault key is unchanged. */
export function addVaultWrapper(payload: NewVaultWrapper) {
  return request<{ success: boolean }>(`${BASE}/keys/wrappers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/** Revokes one way in. The server refuses when it is the last one. */
export function deleteVaultWrapper(id: string) {
  return request<{ success: boolean }>(`${BASE}/keys/wrappers/${id}`, { method: 'DELETE' });
}

/** Notes that a wrapper was just used, for the device list. Advisory only. */
export function markWrapperUsed(id: string) {
  return request<{ success: boolean }>(`${BASE}/keys/wrappers/${id}/used`, { method: 'POST' });
}

/**
 * The selected login method and the account access policy.
 *
 * Allowed emails and domains permit account creation without an invitation.
 * Blocked entries deny existing accounts too and take precedence, except for
 * the verified deployment administrator.
 */
export type LoginMode = 'local' | 'google';
export interface OAuthSettings {
  source: 'environment' | 'none' | 'admin' | 'unreadable';
  clientId: string;
  callbackUrl: string;
  hasEnvironment: boolean;
}
export interface LoginOptions {
  mode: LoginMode;
  google?: { clientId: string; clientSecret: string } | null;
  password?: string;
}

function sendLogin<T>(path: string, payload: unknown, method = 'POST') {
  return request<T>(`${BASE}/auth/${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
}
export function localLogin(email: string, password: string, newPassword?: string) {
  return sendLogin<{ changeRequired?: boolean }>('login', { email, password, newPassword });
}
export function setupLogin(email: string | undefined, options: LoginOptions) {
  return sendLogin('setup', { email, ...options });
}
export function resetPassword(userId: string, password: string) {
  return sendLogin(`admin/users/${encodeURIComponent(userId)}/password`, { password }, 'PUT');
}

export interface SsoConfig {
  mode?: LoginMode;
  enabled: boolean;
  allowedDomains: string[];
  allowedEmails: string[];
  blockedDomains: string[];
  blockedEmails: string[];
}

export function fetchAdminSsoConfig() {
  return request<{ config: SsoConfig; google: OAuthSettings }>(`${BASE}/auth/admin/sso-config`);
}

export function setAdminSsoConfig(payload: SsoConfig & LoginOptions) {
  return request<{ config: SsoConfig; google: OAuthSettings }>(`${BASE}/auth/admin/sso-config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

// ── Pages ──

export interface FetchPagesResult {
  tree: {
    personal: TreeNode[];
    shared?: TreeNode[];
    teams: Record<string, TreeNode[]>;
  };
  favorites: string[];
  teams: Team[];
}

export interface Workspace {
  id: string;
  name: string;
  ownerId: string | null;
  role: 'owner' | 'member' | 'guest';
  defaultTeamId: string | null;
  memberCount?: number;
  createdAt: number;
  updatedAt: number;
}
export interface WorkspaceInvitation {
  id: string;
  workspaceId: string;
  workspaceName: string;
}
export interface WorkspaceMember {
  id: string;
  username: string;
  name: string;
  email: string;
  role: 'owner' | 'member';
}
export function fetchWorkspaces() {
  return request<{ workspaces: Workspace[]; invitations: WorkspaceInvitation[] }>(
    `${BASE}/workspaces`,
  );
}
export function createWorkspace(name: string) {
  return request<{ workspace: Workspace }>(`${BASE}/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}
export function fetchWorkspace(id: string) {
  return request<{
    members: WorkspaceMember[];
    invitations: Array<{ id: string; email: string; username: string }>;
  }>(`${BASE}/workspaces/${id}`);
}
export function renameWorkspace(id: string, name: string) {
  return request(`${BASE}/workspaces/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}
export function inviteToWorkspace(id: string, email: string) {
  return request(`${BASE}/workspaces/${id}/invitations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
}
export function removeWorkspaceMember(id: string, userId: string) {
  return request(`${BASE}/workspaces/${id}/members/${userId}`, { method: 'DELETE' });
}
export function cancelWorkspaceInvitation(id: string, inviteId: string) {
  return request(`${BASE}/workspaces/${id}/invitations/${inviteId}`, { method: 'DELETE' });
}
export function leaveWorkspace(id: string) {
  return request(`${BASE}/workspaces/${id}/leave`, { method: 'POST' });
}
export function answerWorkspaceInvitation(id: string, accept: boolean) {
  return request<{ workspaceId: string }>(
    `${BASE}/workspace-invitations/${id}/${accept ? 'accept' : 'decline'}`,
    { method: 'POST' },
  );
}

export interface WorkspaceRetentionPolicy {
  trashDays: number;
  deletedDays: number;
}

export function fetchWorkspacePageAnalytics(workspaceId: string, signal?: AbortSignal) {
  return request<WorkspacePageAnalyticsPolicy>(`${BASE}/workspaces/${encodeURIComponent(workspaceId)}/page-analytics`,
    { signal, cache: 'no-store' });
}

export const workspacePageAnalyticsChannel = 'quilt:workspace-page-analytics';

export async function updateWorkspacePageAnalytics(workspaceId: string, enabled: boolean) {
  const policy = await request<WorkspacePageAnalyticsPolicy>(`${BASE}/workspaces/${encodeURIComponent(workspaceId)}/page-analytics`,
    { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) });
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(workspacePageAnalyticsChannel);
    channel.postMessage(workspaceId);
    channel.close();
  }
  return policy;
}

export function fetchWorkspaceRetention(workspaceId: string, signal?: AbortSignal) {
  return request<WorkspaceRetentionPolicy>(`${BASE}/workspaces/${encodeURIComponent(workspaceId)}/retention`, {
    headers: { 'X-Workspace-Id': workspaceId }, signal, cache: 'no-store',
  });
}

export function updateWorkspaceRetention(workspaceId: string, policy: WorkspaceRetentionPolicy & { confirmationName?: string }, signal?: AbortSignal) {
  return request<WorkspaceRetentionPolicy>(`${BASE}/workspaces/${encodeURIComponent(workspaceId)}/retention`, {
    method: 'PUT', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify(policy), signal,
  });
}

function workspaceContentPath(workspaceId: string, trashId?: string) {
  const base = `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/content-search`;
  return trashId === undefined ? base : `${base}/${encodeURIComponent(trashId)}`;
}

type WorkspaceContentQuery = WorkspaceContentFilters & {
  status: WorkspaceContentStatus;
  query: string;
};

function workspaceContentQuery({ status, query: search, ...criteria }: WorkspaceContentQuery) {
  const query = new URLSearchParams({ status });
  if (search) query.set('q', search);
  for (const [name, value] of Object.entries(criteria))
    if (value !== undefined) query.set(name, String(value));
  return query;
}

export function fetchWorkspaceContent(workspaceId: string, { cursor, ...filters }: WorkspaceContentQuery & {
  cursor?: string;
}, signal?: AbortSignal) {
  const query = workspaceContentQuery(filters);
  if (cursor) query.set('cursor', cursor);
  return request<WorkspaceContentResults>(`${workspaceContentPath(workspaceId)}?${query}`, {
    headers: { 'X-Workspace-Id': workspaceId }, signal, cache: 'no-store',
  });
}

export async function exportWorkspaceContent(workspaceId: string, filters: WorkspaceContentQuery, signal?: AbortSignal) {
  const response = await requestResponse(`${workspaceContentPath(workspaceId)}/export?${workspaceContentQuery(filters)}`, {
    headers: { 'X-Workspace-Id': workspaceId, Accept: 'text/csv' }, signal, cache: 'no-store',
  });
  return response.blob();
}

function workspaceContentManagementPath(workspaceId: string, status: WorkspaceContentManagementStatus, recordId: string) {
  return `${workspaceContentPath(workspaceId)}/manage/${status}/${encodeURIComponent(recordId)}`;
}

export function fetchWorkspaceContentManagement(workspaceId: string, status: WorkspaceContentManagementStatus,
  recordId: string, signal?: AbortSignal) {
  return request<WorkspaceContentManagementDetail>(workspaceContentManagementPath(workspaceId, status, recordId), {
    headers: { 'X-Workspace-Id': workspaceId }, signal, cache: 'no-store',
  });
}

export function updateWorkspaceContentManagement(workspaceId: string, status: WorkspaceContentManagementStatus,
  recordId: string, change: WorkspaceContentManagementRequest, signal?: AbortSignal) {
  return request<WorkspaceContentManagementDetail>(workspaceContentManagementPath(workspaceId, status, recordId), {
    method: 'PATCH', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify(change), signal,
  });
}

export function fetchWorkspaceContentFacets(workspaceId: string, signal?: AbortSignal) {
  return request<WorkspaceContentFacets>(`${workspaceContentPath(workspaceId)}/facets`, {
    headers: { 'X-Workspace-Id': workspaceId }, signal, cache: 'no-store',
  });
}

export function fetchWorkspaceContentPermissions(workspaceId: string, trashId: string, signal?: AbortSignal) {
  return request<WorkspaceContentPermissions>(`${workspaceContentPath(workspaceId, trashId)}/permissions`, {
    headers: { 'X-Workspace-Id': workspaceId }, signal, cache: 'no-store',
  });
}

export function restoreWorkspaceContent(workspaceId: string, trashId: string,
  destination: WorkspaceRestoreDestination, signal?: AbortSignal) {
  return request<WorkspaceContentRestoreResult>(`${workspaceContentPath(workspaceId, trashId)}/restore`, {
    method: 'POST', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ destination }), signal,
  });
}

export function deleteWorkspaceContent(workspaceId: string, trashId: string, signal?: AbortSignal) {
  return request<{ success: boolean }>(workspaceContentPath(workspaceId, trashId), {
    method: 'DELETE', headers: { 'X-Workspace-Id': workspaceId }, signal,
  });
}

export function fetchPages({ workspaceId, signal }: { workspaceId?: string | null; signal?: AbortSignal } = {}) {
  return request<FetchPagesResult>(`${BASE}/pages`, {
    headers: workspaceId ? { 'X-Workspace-Id': workspaceId } : undefined,
    signal,
  });
}

export function fetchLibrary(workspaceId: string, signal?: AbortSignal) {
  return request<LibraryResult>(`${BASE}/library`, { headers: { 'X-Workspace-Id': workspaceId }, signal, cache: 'no-store' });
}

export function fetchSidebarLayout(workspaceId: string, signal?: AbortSignal) {
  return request<SidebarLayout>(`${BASE}/sidebar`, {
    headers: { 'X-Workspace-Id': workspaceId }, signal, cache: 'no-store',
  });
}

export function updateSidebarLayout(workspaceId: string, change: SidebarChange, signal?: AbortSignal) {
  return request<SidebarLayout>(`${BASE}/sidebar`, {
    method: 'PATCH', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify(change), signal,
  });
}

export function saveLibraryPreferences(workspaceId: string, patch: LibraryPreferences, signal?: AbortSignal) {
  return request<{ preferences: LibraryPreferences }>(`${BASE}/library/preferences`, {
    method: 'PATCH', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify(patch), signal,
  });
}

export function recordLibraryVisit(workspaceId: string, id: string, signal?: AbortSignal) {
  return request<{ success: boolean }>(`${BASE}/library/visits/${encodeURIComponent(id)}`, {
    method: 'POST', headers: { 'X-Workspace-Id': workspaceId }, signal,
  });
}

export function removeLibraryFavorites(workspaceId: string, ids: string[]) {
  return request<{ favorites: string[] }>(`${BASE}/library/favorites`, {
    method: 'DELETE', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
}

export function addLibraryFavorites(workspaceId: string, ids: string[]) {
  return request<{ success: boolean }>(`${BASE}/library/favorites`, {
    method: 'POST', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
}

export function removeLibraryVisits(workspaceId: string, ids: string[]) {
  return request<{ success: boolean }>(`${BASE}/library/visits`, {
    method: 'DELETE', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
}

export function moveLibraryPages(workspaceId: string, ids: string[], destination: LibraryMoveDestination,
  placement?: LibraryMoveRequest['placement'], rowDestination?: LibraryMoveRequest['rowDestination']) {
  return request<LibraryMoveResult>(`${BASE}/library/move`, {
    method: 'POST', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, destination, placement, rowDestination }),
  });
}

export function applyLibraryNestedMoveHistory(workspaceId: string, transition: LibraryNestedMoveHistoryRequest) {
  return request<LibraryNestedMoveHistoryResult>(`${BASE}/library/move/nested-history`, {
    method: 'POST', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify(transition),
  });
}

export function applyLibraryRowImportHistory(workspaceId: string, history: LibraryRowImportHistoryRequest) {
  return request<LibraryMoveResult>(`${BASE}/library/move/row-import-history`, {
    method: 'POST', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify(history),
  });
}

export function duplicateWorkspacePages(workspaceId: string, options: WorkspaceCopyRequest) {
  return request<WorkspaceCopyResult>(`${BASE}/library/duplicate`, {
    method: 'POST', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  });
}

export function trashLibraryPages(workspaceId: string, ids: string[], conversion?: ConversionGuard) {
  return request<LibraryTrashResult>(`${BASE}/library/trash`, {
    method: 'POST', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, conversion }),
  });
}

export function restoreLibraryTrash(workspaceId: string, trashIds: string[]) {
  return request<{ restoredIds: string[]; remainingTrashIds: string[] }>(`${BASE}/library/trash/restore`, {
    method: 'POST', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashIds }),
  });
}

export function updateLibraryPageIcons(workspaceId: string, ids: string[], icon: string) {
  return request<{ updatedIds: string[] }>(`${BASE}/library/icons`, {
    method: 'PATCH', headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, icon }),
  });
}

export function fetchPage(id: string, workspaceId?: string | null,
  options?: { signal?: AbortSignal; trackRevision?: boolean; feedReactions?: boolean }) {
  return request<Page & { content: string; feedReactions?: DatabaseFeedReaction[] }>(
    `${BASE}/pages/${id}${options?.feedReactions ? '?feedReactions=true' : ''}`,
    { headers: workspaceId ? { 'X-Workspace-Id': workspaceId } : undefined, signal: options?.signal },
    options?.trackRevision,
  );
}

export function updateDatabaseFeedReaction(pageId: string, emoji: string, active: boolean) {
  return request<{ reactions: DatabaseFeedReaction[] }>(
    `${BASE}/pages/${encodeURIComponent(pageId)}/feed-reactions`,
    { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ emoji, active }) },
  );
}

export type PageViewSurface = 'workspace' | 'link' | 'publication';

export function recordOpenedPage(id: string, eventId: string, surface: PageViewSurface, rowId?: string) {
  const parent = surface === 'publication' ? 'public' : surface === 'link' ? 'link-pages' : 'pages';
  const row = surface === 'publication' && rowId ? `/rows/${encodeURIComponent(rowId)}` : '';
  return request<{ recorded: boolean }>(`${BASE}/${parent}/${encodeURIComponent(id)}${row}/views`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eventId }) });
}

export function fetchPageAnalytics(pageId: string, days: PageAnalyticsPeriod, signal?: AbortSignal) {
  return request<PageAnalytics>(`${BASE}/pages/${encodeURIComponent(pageId)}/analytics?days=${days}`,
    { headers: databaseReaderCalendarHeaders(), signal, cache: 'no-store' });
}

export function fetchPageViewPreference(pageId: string, signal?: AbortSignal) {
  return request<PageViewPreference>(`${BASE}/pages/${encodeURIComponent(pageId)}/view-preferences`, { signal, cache: 'no-store' });
}

export function updatePageViewPreference(pageId: string, mode: PageViewMode) {
  return request<PageViewPreference>(`${BASE}/pages/${encodeURIComponent(pageId)}/view-preferences`,
    { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) });
}

export function fetchAccountPageViewMode(signal?: AbortSignal) {
  return request<{ mode: AccountPageViewMode }>(`${BASE}/preferences/page-views`, { signal, cache: 'no-store' });
}

export function updateAccountPageViewMode(mode: AccountPageViewMode) {
  return request<{ mode: AccountPageViewMode }>(`${BASE}/preferences/page-views`,
    { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) });
}

interface PageArchiveResponse { archive: PageArchiveStatus | null }

export function fetchPageArchive(pageId: string, signal?: AbortSignal) {
  return request<PageArchiveResponse>(`${BASE}/pages/${encodeURIComponent(pageId)}/archive`, { signal, cache: 'no-store' });
}

export function updatePageArchive(pageId: string, archived: boolean, signal?: AbortSignal) {
  return request<PageArchiveResponse>(`${BASE}/pages/${encodeURIComponent(pageId)}/archive`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived }), signal,
  });
}

export type PageAccessRequestStatus = 'available' | 'pending' | 'approved' | 'declined' | 'accessible';
export type PageAccessRequestIntent = 'view' | 'edit';
type PageAccessRequestState = { status: PageAccessRequestStatus; requestId: string | null };

function pageAccessRequestPath(pageId: string, intent: PageAccessRequestIntent) {
  return `${BASE}/pages/${encodeURIComponent(pageId)}/access-request${intent === 'edit' ? '?intent=edit' : ''}`;
}

export function fetchPageAccessRequest(pageId: string, intent: PageAccessRequestIntent, signal?: AbortSignal) {
  return request<PageAccessRequestState>(pageAccessRequestPath(pageId, intent), {
    signal,
    cache: 'no-store',
  });
}

export function requestPageAccess(pageId: string, intent: PageAccessRequestIntent, message?: string) {
  return request<PageAccessRequestState>(pageAccessRequestPath(pageId, intent), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message }),
  });
}

export function createPage(opts: {
  parentId?: string | null;
  type?: string;
  scope?: string;
  teamId?: string | null;
  title?: string;
  databaseView?: DbView['type'];
  creationId?: string;
  initialBlocks?: import('./editor/block-types').Block[];
  workspaceId?: string | null;
}) {
  return request<Page>(`${BASE}/pages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.workspaceId ? { 'X-Workspace-Id': opts.workspaceId } : {}),
    },
    body: JSON.stringify({
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.initialBlocks?.length ? { initialBlocks: opts.initialBlocks } : {}),
      ...(opts.creationId ? { creationId: opts.creationId } : {}),
      ...(opts.databaseView ? { databaseView: opts.databaseView } : {}),
      parentId: opts.parentId || null,
      type: opts.type || 'doc',
      scope: opts.scope || 'personal',
      teamId: opts.teamId || null,
    }),
  });
}

export function updatePage(
  id: string,
  fields: Partial<Pick<Page, 'title' | 'icon' | 'cover' | 'parentId'>>,
) {
  return request<Page>(`${BASE}/pages/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  });
}

export function saveContent(id: string, content: string) {
  return request<{ success: boolean }>(`${BASE}/pages/${id}/content`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      ...(contentRevisions.has(id) ? { 'If-Match': contentRevisions.get(id)! } : {}),
    },
    body: JSON.stringify({ content }),
  });
}

export function deletePage(id: string, workspaceId?: string | null) {
  return request<{ success: boolean }>(`${BASE}/pages/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    ...(workspaceId ? { headers: { 'X-Workspace-Id': workspaceId } } : {}),
  });
}

export function reorderPage(id: string, parentId: string | null, order: number) {
  return request<{ success: boolean }>(`${BASE}/pages/${id}/reorder`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentId, order }),
  });
}

// ── Search ──

export interface SearchResult {
  id: string;
  title: string;
  type: string;
  icon: string;
  snippet: string;
  path: string;
  updatedAt: number;
  createdAt: number;
  archived?: true;
}
export interface SearchOptions {
  contentStatus?: SearchContentStatus;
  type?: 'all' | 'doc' | 'database';
  titleOnly?: boolean;
  days?: string;
  sort?: string;
  recentIds?: string[];
}
export interface SearchResponse {
  results: SearchResult[];
  recent: SearchResult[];
  hasMore: boolean;
}
export function search(query: string, options: SearchOptions = {}, signal?: AbortSignal) {
  const params = new URLSearchParams({ q: query });
  if (options.type && options.type !== 'all') params.set('type', options.type);
  if (options.titleOnly) params.set('titleOnly', '1');
  if (options.days) params.set('days', options.days);
  if (options.sort && options.sort !== 'relevance') params.set('sort', options.sort);
  if (options.recentIds?.length) params.set('recent', options.recentIds.join(','));
  if (options.contentStatus && options.contentStatus !== 'active') params.set('contentStatus', options.contentStatus);
  return request<SearchResponse>(`${BASE}/search?${params}`, { signal });
}

export function searchUsers(query: string) {
  return request<{ users: { id: string; username: string; name: string }[] }>(
    `${BASE}/users/search?q=${encodeURIComponent(query)}`,
  );
}

// ── Favorites ──

export function fetchFavorites() {
  return request<{ favorites: string[] }>(`${BASE}/favorites`);
}

export function toggleFavorite(pageId: string) {
  return request<{ favorites: string[] }>(`${BASE}/favorites/${pageId}`, { method: 'PUT' });
}

// ── Database ──

export function openDatabaseUniqueId(value: string, workspaceId: string, signal?: AbortSignal) {
  return request<{ pageId: string }>(`${BASE}/database/unique-id/${encodeURIComponent(value)}/open`, {
    method: 'POST', headers: { 'X-Workspace-Id': workspaceId }, signal,
  });
}

export function moveDatabase(id: string, parentId: string | null, workspaceId: string | null) {
  return request<Page>(`${BASE}/database/${encodeURIComponent(id)}/move`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
    },
    body: JSON.stringify({ parentId }),
  });
}

export function duplicateDatabase(id: string, withContent: boolean, requestId: string, workspaceId?: string | null) {
  return request<Page>(`${BASE}/database/${encodeURIComponent(id)}/duplicate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
    },
    body: JSON.stringify({ withContent, requestId }),
  });
}

export function fetchDatabase(id: string, signal?: AbortSignal, workspaceId?: string | null) {
  return request<DbData>(`${BASE}/database/${id}`, {
    headers: workspaceId ? { 'X-Workspace-Id': workspaceId } : undefined,
    signal,
  });
}

export interface DatabaseViewIndex {
  views: Pick<DbView, 'id' | 'name' | 'type'>[];
  defaultViewId: string;
  relations?: { id: string; name: string }[];
}

export function fetchDatabaseViewIndex(id: string, signal?: AbortSignal, relatedTo?: string) {
  const context = relatedTo ? `?${new URLSearchParams({ relatedTo })}` : '';
  return request<DatabaseViewIndex>(`${BASE}/database/${encodeURIComponent(id)}/views${context}`, { signal });
}

export function fetchLinkedDatabaseView(id: string, signal?: AbortSignal,
  options?: { workspaceId?: string | null; hostPageId?: string }) {
  const context = options?.hostPageId ? `?${new URLSearchParams({ hostPageId: options.hostPageId })}` : '';
  return request<import('../../../worker/src/lib/database-linked').LinkedDatabaseViewData>(
    `${BASE}/database/linked/${encodeURIComponent(id)}${context}`, {
      signal, headers: options?.workspaceId ? { 'X-Workspace-Id': options.workspaceId } : undefined,
    },
  );
}

export function fetchDatabaseSourceViews(hostId: string, signal?: AbortSignal) {
  return request<{ views: import('../../../worker/src/lib/database-linked').DatabaseSourceView[]; primaryRetired?: boolean }>(
    `${BASE}/database/${encodeURIComponent(hostId)}/linked-sources`, { signal },
  );
}

export function addDatabaseSourceView(hostId: string, sourceId: string, id: string, viewId?: string) {
  return request<{ id: string }>(`${BASE}/database/${encodeURIComponent(hostId)}/linked-sources`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, sourceId, viewId }),
  });
}

export function fetchSourceViewCopies(linkId: string, signal?: AbortSignal) {
  return request<{ views: DatabaseViewIndex['views']; viewRevision: string }>(
    `${BASE}/database/linked/${encodeURIComponent(linkId)}/copy-views`, { signal },
  );
}

export function copySourceView(linkId: string, sourceViewId: string, viewRevision: string) {
  return request<{ viewRevision: string }>(`${BASE}/database/linked/${encodeURIComponent(linkId)}/copy-view`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceViewId, viewRevision }),
  });
}

export function createDatabaseSource(hostId: string, id: string) {
  return request<{ id: string; sourceId: string }>(`${BASE}/database/${encodeURIComponent(hostId)}/owned-sources`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
  });
}

export function trashDatabaseSource(hostId: string, sourceId: string, viewCount: number) {
  return request<{ success: boolean; trashId: string }>(
    `${BASE}/database/${encodeURIComponent(hostId)}/owned-sources/${encodeURIComponent(sourceId)}?views=${viewCount}`,
    { method: 'DELETE' },
  );
}

export function moveDatabaseSource(
  hostId: string, sourceId: string, options: { id: string; destinationId: string; moveViews: boolean; viewCount: number },
) {
  return request<{ databaseId: string; viewId: string }>(
    `${BASE}/database/${encodeURIComponent(hostId)}/owned-sources/${encodeURIComponent(sourceId)}/move`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options) },
  );
}

export function removeDatabaseSourceView(hostId: string, linkId: string, allViews = false) {
  const scope = allViews ? '?source=1' : '';
  return request<{ success: boolean }>(`${BASE}/database/${encodeURIComponent(hostId)}/linked-sources/${encodeURIComponent(linkId)}${scope}`,
    { method: 'DELETE' });
}

export function saveLinkedDatabaseView(
  sourceId: string, pageId: string, view: DbView, workspaceId?: string | null,
  options?: { anchorId: string; signal: AbortSignal },
) {
  return request<{ id: string; pageId: string }>(`${BASE}/database/${sourceId}/linked`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
    },
    body: JSON.stringify({ id: view.id, pageId, view, ...(options && { anchorId: options.anchorId }) }),
    signal: options?.signal,
  });
}

export function createDatabaseBlock(
  pageId: string, id: string, anchorId: string, mode: DatabaseBlockMode, dashboardName?: string,
) {
  return request<{ sourceId: string; linkId: string; blockId: string }>(
    `${BASE}/pages/${encodeURIComponent(pageId)}/database-block`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, anchorId, mode, dashboardName }),
    },
  );
}

export function updateLinkedDatabaseView(id: string, view: DbView, viewRevision: string) {
  return request<{ success: boolean; viewRevision: string }>(`${BASE}/database/linked/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ view, viewRevision }),
  });
}

export function moveLinkedViewRows(action: DbViewRowOrderMutation, viewRevision: string) {
  return request<{ success: boolean; rowHistory?: DbRowHistoryResult }>(`${BASE}/database/linked/${encodeURIComponent(action.id)}/row-move`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, viewRevision }),
  });
}

export function changeLinkedTableProperty(id: string, operation: DbLinkedPropertyOperation, viewRevision: string) {
  return request<{ viewRevision: string; propertyId: string; revision: number }>(
    `${BASE}/database/linked/${encodeURIComponent(id)}/properties`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operation, viewRevision }),
    },
  );
}

export function updateLinkedDatabaseColorRule(id: string, colorOperation: DbConditionalColorOperation, viewRevision: string) {
  return request<{ success: boolean; viewRevision?: string; conditionalColors?: DbConditionalColorRule[] }>(
    `${BASE}/database/linked/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ colorOperation, viewRevision }),
    },
  );
}

const databaseFormPath = (databaseId: string, viewId: string) =>
  `${BASE}/database/${encodeURIComponent(databaseId)}/forms/${encodeURIComponent(viewId)}`;
const publicDatabaseFormApi = (token: string) => `${BASE}/form-responses/${encodeURIComponent(token)}`;

export function searchDatabasePlaces(input: string | [number, number], lang: string, signal: AbortSignal, token?: string) {
  const path = token ? `${publicDatabaseFormApi(token)}/places` : `${BASE}/places`;
  const query = new URLSearchParams(typeof input === 'string' ? { q: input, lang }
    : { lat: String(input[0]), lon: String(input[1]), lang });
  return request<DbPlace[]>(`${path}?${query}`, {
    signal, ...(token && { credentials: 'omit' }),
  });
}

function uploadFormFile(path: string, file: File, anonymous = false) {
  return request<{ url: string }>(path, {
    method: 'POST', ...(anonymous && { credentials: 'omit' }),
    headers: { 'Content-Type': 'application/octet-stream', 'X-Form-Filename': encodeURIComponent(file.name) }, body: file,
  });
}

export function uploadDatabaseFormFile(
  form: { publicToken: string } | { databaseId: string; viewId: string }, submissionId: string, propertyId: string, file: File,
) {
  const publicForm = 'publicToken' in form;
  const path = publicForm ? publicDatabaseFormApi(form.publicToken) : databaseFormPath(form.databaseId, form.viewId);
  return uploadFormFile(`${path}/files/${encodeURIComponent(submissionId)}/${encodeURIComponent(propertyId)}`, file, publicForm);
}

export function getDatabaseForm(databaseId: string, viewId: string, signal?: AbortSignal) {
  return request<DbFormResponseSchema>(databaseFormPath(databaseId, viewId), { signal });
}

export function searchDatabaseFormPeople(databaseId: string, viewId: string, q: string, signal: AbortSignal, preview = false) {
  const query = new URLSearchParams({ q, ...(preview && { preview: 'true' }) });
  return request<DbFormReference[]>(`${databaseFormPath(databaseId, viewId)}/people?${query}`, { signal });
}

export function searchDatabaseFormRelations(
  form: { publicToken: string } | { databaseId: string; viewId: string; preview?: boolean; publicPreview?: boolean },
  propertyId: string, q: string, signal: AbortSignal,
) {
  const isPublic = 'publicToken' in form;
  const path = isPublic ? publicDatabaseFormApi(form.publicToken) : databaseFormPath(form.databaseId, form.viewId);
  const query = new URLSearchParams({ q, ...(!isPublic && form.preview && { preview: 'true' }),
    ...(!isPublic && form.publicPreview && { public: 'true' }) });
  return request<DbFormReference[]>(`${path}/relations/${encodeURIComponent(propertyId)}?${query}`,
    { signal, ...(isPublic && { credentials: 'omit' }) });
}

export function submitDatabaseForm(
  databaseId: string, viewId: string, submissionId: string, answers: Record<string, DbValue>, expectedAnonymous?: boolean,
) {
  return request<DbFormSubmitResult>(databaseFormPath(databaseId, viewId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ submissionId, answers, expectedAnonymous }),
  });
}

export function getPublicDatabaseForm(token: string, signal?: AbortSignal) {
  return request<DbFormResponseSchema>(publicDatabaseFormApi(token), { signal, credentials: 'omit' });
}

export function submitPublicDatabaseForm(token: string, submissionId: string, answers: Record<string, DbValue>) {
  return request<DbFormSubmitResult>(publicDatabaseFormApi(token), {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ submissionId, answers }),
  });
}

export function getDatabaseFormSharing(databaseId: string, viewId: string, signal?: AbortSignal) {
  return request<DbFormSharing>(`${databaseFormPath(databaseId, viewId)}/sharing`, { signal });
}

export function setDatabaseFormSharing(databaseId: string, viewId: string, settings: {
  audience: DbFormAudience; workspaceAnonymous?: boolean; submissionAccess?: DbFormSubmissionAccess;
}) {
  return request<DbFormSharing>(`${databaseFormPath(databaseId, viewId)}/sharing`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  });
}

export function getDatabaseFormEmailPreference(databaseId: string, viewId: string, signal?: AbortSignal) {
  return request<DbFormEmailPreference>(`${databaseFormPath(databaseId, viewId)}/email-copy`, { signal });
}

export function setDatabaseFormEmailPreference(databaseId: string, viewId: string, enabled: boolean) {
  return request<DbFormEmailPreference>(`${databaseFormPath(databaseId, viewId)}/email-copy`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
}

const databaseSubmissionPagePath = (pageId: string) => `${BASE}/database/submission-pages/${encodeURIComponent(pageId)}`;

export function uploadDatabaseFormSubmissionFile(pageId: string, propertyId: string, file: File) {
  return uploadFormFile(`${databaseSubmissionPagePath(pageId)}/files/${encodeURIComponent(propertyId)}`, file);
}

export function getDatabaseFormSubmission(pageId: string, signal?: AbortSignal) {
  return request<DbFormSubmissionPage>(databaseSubmissionPagePath(pageId), { signal });
}

export function searchDatabaseFormSubmissionPeople(pageId: string, q: string, signal: AbortSignal) {
  return request<DbFormReference[]>(`${databaseSubmissionPagePath(pageId)}/people?${new URLSearchParams({ q })}`, { signal });
}

export function searchDatabaseFormSubmissionRelations(pageId: string, propertyId: string, q: string, signal: AbortSignal) {
  return request<DbFormReference[]>(`${databaseSubmissionPagePath(pageId)}/relations/${encodeURIComponent(propertyId)}?${new URLSearchParams({ q })}`, { signal });
}

export function updateDatabaseFormSubmission(pageId: string, changes: Record<string, { before: DbValue; after: DbValue }>) {
  return request<DbFormSubmissionPage>(databaseSubmissionPagePath(pageId), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ changes }),
  });
}

export function saveDatabase(id: string, data: DbData) {
  return request<{ success: boolean }>(`${BASE}/database/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

const deletedDatabasePropertiesPath = (id: string) => `${BASE}/database/${encodeURIComponent(id)}/deleted-properties`;

export function fetchDeletedDatabaseProperties(id: string, signal?: AbortSignal) {
  return request<{ properties: DbDeletedProperty[] }>(deletedDatabasePropertiesPath(id), { signal });
}

export function restoreDeletedDatabaseProperty(id: string, deletionId: string) {
  return request<DbData>(`${deletedDatabasePropertiesPath(id)}/${encodeURIComponent(deletionId)}/restore`, { method: 'POST' });
}

export function purgeDeletedDatabaseProperty(id: string, deletionId: string) {
  return request<{ success: boolean; data?: DbData }>(`${deletedDatabasePropertiesPath(id)}/${encodeURIComponent(deletionId)}`, { method: 'DELETE' });
}

export function purgeDeletedDatabaseProperties(id: string, deletionIds: string[]) {
  return request<{ success: boolean; data?: DbData }>(deletedDatabasePropertiesPath(id), {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deletionIds }),
  });
}

export function addDatabaseRow(id: string, cells: Record<string, DbValue> = {}) {
  return request<{ success: boolean; row: DbRow }>(`${BASE}/database/${id}/row`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cells }),
  });
}

export function updateDatabaseRow(id: string, rowId: string, cells: Record<string, DbValue>) {
  return request<{ success: boolean; row: DbRow }>(`${BASE}/database/${id}/row/${rowId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cells }),
  });
}

export function createDatabaseRelationPage(
  id: string, rowId: string, propertyId: string, body: DbRelationCreateRequest, workspaceId?: string | null,
) {
  return request<DbRelationCreateResult>(
    `${BASE}/database/${encodeURIComponent(id)}/row/${encodeURIComponent(rowId)}/relation/${encodeURIComponent(propertyId)}/create`,
    { method: 'POST', headers: { 'Content-Type': 'application/json', ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}) }, body: JSON.stringify(body) },
  );
}

export function deleteDatabaseRow(id: string, rowId: string) {
  return request<{ success: boolean }>(`${BASE}/database/${id}/row/${rowId}`, {
    method: 'DELETE',
  });
}

export function mutateDatabase(id: string, action: DbMutation, workspaceId?: string | null) {
  return request<DbData>(`${BASE}/database/${id}/mutate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(action.type === 'row.runButton' && action.expected.editPages?.length ? databaseReaderCalendarHeaders() : {}),
      ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
    },
    body: JSON.stringify(action),
  });
}
export function fetchDatabaseTemplateRepeat(id: string, templateId: string, signal?: AbortSignal) {
  return request<{ repeat: import('../../../worker/src/lib/database-recurrence').DbTemplateRepeat | null }>(
    `${BASE}/database/${encodeURIComponent(id)}/templates/${encodeURIComponent(templateId)}/repeat`,
    { signal },
  );
}

export function saveDatabaseTemplateRepeat(
  id: string,
  templateId: string,
  settings: import('../../../worker/src/lib/database-recurrence').DbTemplateRepeatSettings | null,
) {
  return request<{ repeat: import('../../../worker/src/lib/database-recurrence').DbTemplateRepeat | null }>(
    `${BASE}/database/${encodeURIComponent(id)}/templates/${encodeURIComponent(templateId)}/repeat`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings }),
    },
  );
}
export function databaseRowPage(id: string, rowId: string, workspaceId?: string | null) {
  return request<{ pageId: string }>(
    `${BASE}/database/${id}/row/${rowId}/page`,
    workspaceId ? { headers: { 'X-Workspace-Id': workspaceId } } : undefined,
  );
}

export function moveDatabaseRows(id: string, rowIds: string[], destination: LibraryMoveDestination,
  workspaceId: string, confirmation?: string, options?: Pick<DatabaseRowMoveRequest, 'insertAtStart' | 'sibling' | 'placement'>) {
  return request<DatabaseRowMoveResult>(`${BASE}/database/${encodeURIComponent(id)}/rows/move`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': workspaceId },
    body: JSON.stringify({ rowIds, destination, confirmation, ...options }),
  });
}

export function undoDatabaseRowMove(id: string, undoId: string, workspaceId: string) {
  return request<DatabaseRowMoveUndoResult>(`${BASE}/database/${encodeURIComponent(id)}/rows/move/undo`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': workspaceId },
    body: JSON.stringify({ undoId }),
  });
}

export function redoDatabaseRowMove(id: string, redoId: string, workspaceId: string) {
  return request<DatabaseRowMoveResult>(`${BASE}/database/${encodeURIComponent(id)}/rows/move/redo`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': workspaceId },
    body: JSON.stringify({ redoId }),
  });
}

// ── Trash ──

export function fetchTrash(workspaceId?: string, signal?: AbortSignal) {
  return request<{ items: TrashItem[] }>(`${BASE}/trash`, {
    signal, headers: workspaceId ? { 'X-Workspace-Id': workspaceId } : undefined,
  });
}

export function fetchTrashPreview(trashId: string, workspaceId: string, signal?: AbortSignal) {
  return request<TrashPreview>(`${BASE}/trash/${encodeURIComponent(trashId)}`, {
    signal, headers: { 'X-Workspace-Id': workspaceId },
  });
}

export function restoreTrash(trashId: string, workspaceId?: string) {
  return request<{ success: boolean; page: Page; sourceView?: { databaseId: string; viewId: string } }>(
    `${BASE}/trash/${encodeURIComponent(trashId)}/restore`, {
      method: 'POST', headers: workspaceId ? { 'X-Workspace-Id': workspaceId } : undefined,
    },
  );
}

export function permanentDeleteTrash(trashId: string, workspaceId?: string) {
  return request<{ success: boolean }>(`${BASE}/trash/${encodeURIComponent(trashId)}`, {
    method: 'DELETE', headers: workspaceId ? { 'X-Workspace-Id': workspaceId } : undefined,
  });
}

export function emptyTrash() {
  return request<{ success: boolean }>(`${BASE}/trash`, { method: 'DELETE' });
}

// ── History ──

export function fetchHistory(pageId: string) {
  return request<DocumentHistoryData>(`${BASE}/history/${pageId}`);
}

export function fetchHistoryVersion(pageId: string, filename: string) {
  return request<{ content: string; filename: string }>(
    `${BASE}/history/${pageId}/version/${filename}`,
  );
}

export function restoreHistoryVersion(pageId: string, filename: string, contentUpdatedAt: number) {
  return request<{ restored: boolean; updatedAt: number }>(
    `${BASE}/history/${encodeURIComponent(pageId)}/version/${encodeURIComponent(filename)}/restore`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentUpdatedAt }),
    },
  );
}

// ── Comments ──

export interface CommentRequestOptions {
  publicLink?: boolean;
  workspaceId?: string;
  signal?: AbortSignal;
}

export type CommentNotificationMode = 'replies' | 'all';

export interface DatabasePropertyCommentSummary {
  rowId: string;
  propertyId: string;
  count: number;
}

export type DatabaseDiscussionScope = 'page' | 'all';

function commentRequestOptions(pageId: string, options?: CommentRequestOptions, json = false): RequestInit {
  return {
    signal: options?.signal,
    headers: {
      ...(json && { 'Content-Type': 'application/json' }),
      ...(options?.publicLink && { 'X-Link-Page-Id': pageId }),
      ...(options?.workspaceId && { 'X-Workspace-Id': options.workspaceId }),
    },
  };
}

export function fetchComments(pageId: string, options?: CommentRequestOptions & { readState?: boolean }) {
  return request<{ comments: Comment[]; notificationMode?: CommentNotificationMode }>(
    `${BASE}/comments/${pageId}${options?.readState ? '?readState=1' : ''}`,
    commentRequestOptions(pageId, options),
  );
}

export function fetchDatabaseDiscussionSummary(databaseId: string, scope: DatabaseDiscussionScope, options?: CommentRequestOptions) {
  return request<{ items: DatabasePropertyCommentSummary[]; rows: Array<{ rowId: string; count: number }> }>(
    `${BASE}/database/${encodeURIComponent(databaseId)}/property-comments?scope=${scope}`,
    commentRequestOptions(databaseId, options),
  );
}

export function fetchInbox(
  workspaceId: string,
  { status, kind, cursor, summary, signal }: {
    status: InboxStatus;
    kind?: InboxKind;
    cursor?: string;
    summary?: boolean;
    signal?: AbortSignal;
  },
) {
  const params = new URLSearchParams({ status });
  if (kind) params.set('kind', kind);
  if (cursor) params.set('cursor', cursor);
  if (summary) params.set('summary', '1');
  return request<InboxResult>(`${BASE}/inbox?${params}`, {
    headers: { 'X-Workspace-Id': workspaceId },
    cache: 'no-store',
    signal,
  });
}

export function fetchWorkspaceUpdates(workspaceId: string, cursor?: string, signal?: AbortSignal) {
  const query = cursor ? `?${new URLSearchParams({ cursor })}` : '';
  return request<WorkspaceUpdatesResult>(`${BASE}/inbox/workspace-updates${query}`, {
    headers: { 'X-Workspace-Id': workspaceId },
    cache: 'no-store',
    signal,
  });
}

export function updateInboxItem(workspaceId: string, id: string, patch: InboxUpdate, signal?: AbortSignal) {
  return request<{ success: boolean }>(`${BASE}/inbox/${encodeURIComponent(id)}`, {
    headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    method: 'PATCH',
    body: JSON.stringify(patch),
    signal,
  });
}

export function updateInboxBatch(
  workspaceId: string,
  patch: { action: InboxBulkAction; kind: InboxKind; status: Exclude<InboxStatus, 'archived'>; asOf: string | null },
  signal?: AbortSignal,
) {
  return request<{ success: boolean; updated: number }>(`${BASE}/inbox`, {
    headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
    method: 'PATCH',
    body: JSON.stringify(patch),
    signal,
  });
}

export function decideInboxAccessRequest(
  workspaceId: string,
  requestId: string,
  decision: InboxRequestDecision,
  signal?: AbortSignal,
) {
  return request<{ success: true; status: Exclude<InboxRequestStatus, 'pending'> }>(
    `${BASE}/access-requests/${encodeURIComponent(requestId)}`,
    {
      headers: { 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' },
      method: 'PATCH',
      body: JSON.stringify(decision),
      signal,
    },
  );
}

export function fetchCommentNotificationMode(pageId: string, options?: CommentRequestOptions) {
  return request<{ notificationMode: CommentNotificationMode }>(
    `${BASE}/comments/${encodeURIComponent(pageId)}/preferences`, commentRequestOptions(pageId, options),
  );
}

export function setCommentNotificationMode(pageId: string, mode: CommentNotificationMode, options?: CommentRequestOptions) {
  return request<{ success: boolean }>(`${BASE}/comments/${pageId}/preferences`, {
    ...commentRequestOptions(pageId, options, true),
    method: 'PUT',
    body: JSON.stringify({ mode }),
  });
}

export function setCommentThreadMute(pageId: string, threadId: string, muted: boolean, options?: CommentRequestOptions) {
  return request<{ success: boolean }>(`${BASE}/comments/${pageId}/${threadId}/mute`, {
    ...commentRequestOptions(pageId, options, true),
    method: 'PUT',
    body: JSON.stringify({ muted }),
  });
}

export function markCommentsRead(pageId: string, threadId: string, commentIds: string[], options?: CommentRequestOptions) {
  return request<{ success: boolean }>(`${BASE}/comments/${pageId}/${threadId}/read`, {
    ...commentRequestOptions(pageId, options, true),
    method: 'PUT',
    body: JSON.stringify({ commentIds }),
  });
}

export function markCommentsUnread(pageId: string, threadId: string, options?: CommentRequestOptions) {
  return request<{ success: boolean }>(`${BASE}/comments/${pageId}/${threadId}/read`, {
    ...commentRequestOptions(pageId, options),
    method: 'DELETE',
  });
}

export function addComment(
  pageId: string,
  text: string,
  parentId?: string | null,
  blockId?: string | null,
  options?: CommentRequestOptions,
  textAnchor?: CommentTextAnchor,
  propertyId?: string,
) {
  return request<{ success: boolean; comment: Comment }>(`${BASE}/comments/${pageId}`, {
    ...commentRequestOptions(pageId, options, true),
    method: 'POST',
    body: JSON.stringify({ text, parentId: parentId || null, blockId, textAnchor, propertyId }),
  });
}

export function reactComment(pageId: string, commentId: string, emoji: string, options?: CommentRequestOptions) {
  return request<{ success: boolean; comment: Comment }>(
    `${BASE}/comments/${pageId}/${commentId}/react`,
    {
      ...commentRequestOptions(pageId, options, true),
      method: 'PUT',
      body: JSON.stringify({ emoji }),
    },
  );
}

export function editComment(pageId: string, commentId: string, text: string, expectedText: string, options?: CommentRequestOptions) {
  return request<{ success: boolean; comment: Comment }>(`${BASE}/comments/${pageId}/${commentId}`, {
    ...commentRequestOptions(pageId, options, true),
    method: 'PATCH',
    body: JSON.stringify({ text, expectedText }),
  });
}

export function resolveComment(pageId: string, commentId: string, options?: CommentRequestOptions) {
  return request<{ success: boolean; comment: Comment }>(
    `${BASE}/comments/${pageId}/${commentId}/resolve`,
    {
      ...commentRequestOptions(pageId, options),
      method: 'PUT',
    },
  );
}

export function deleteComment(pageId: string, commentId: string, options?: CommentRequestOptions) {
  return request<{ success: boolean }>(`${BASE}/comments/${pageId}/${commentId}`, {
    ...commentRequestOptions(pageId, options),
    method: 'DELETE',
  });
}

// ── Teams ──

export function fetchTeams() {
  return request<{ teams: Team[] }>(`${BASE}/teams`);
}

export function createTeam(name: string) {
  return request<Team>(`${BASE}/teams`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

export function fetchTeam(teamId: string) {
  return request<TeamDetail>(`${BASE}/teams/${teamId}`);
}

export function updateTeam(teamId: string, fields: { name?: string }) {
  return request<Team>(`${BASE}/teams/${teamId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  });
}

export function deleteTeam(teamId: string) {
  return request<{ success: boolean }>(`${BASE}/teams/${teamId}`, { method: 'DELETE' });
}

export function inviteToTeam(teamId: string, username: string) {
  return request<Invite>(`${BASE}/teams/${teamId}/invite`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username }),
  });
}

export function leaveTeam(teamId: string) {
  return request<{ success: boolean }>(`${BASE}/teams/${teamId}/leave`, { method: 'POST' });
}

// ── Invites ──

export function fetchInvites() {
  return request<{ invites: Invite[] }>(`${BASE}/invites`);
}

export function acceptInvite(inviteId: string) {
  return request<{ success: boolean; team: Team }>(`${BASE}/invites/${inviteId}/accept`, {
    method: 'POST',
  });
}

export function declineInvite(inviteId: string) {
  return request<{ success: boolean }>(`${BASE}/invites/${inviteId}/decline`, { method: 'POST' });
}

export type PagePermission = 'full' | 'edit' | 'comment' | 'view';
export interface PageSharing {
  general: { access: 'restricted' | 'workspace' | 'team' | 'link'; permission: PagePermission };
  linkAccess: boolean;
  owner: {
    id: string;
    name: string;
    username: string;
    email: string;
    profileImage?: string;
  } | null;
  people: Array<{
    id: string;
    name: string;
    username: string;
    email: string;
    profileImage?: string;
    permission: PagePermission;
  }>;
  permission: PagePermission;
  inherited: { id: string; title: string } | null;
}
export const fetchPageSharing = (id: string) =>
  request<PageSharing>(`${BASE}/pages/${encodeURIComponent(id)}/sharing`);
export const changePageSharing = (
  id: string,
  body: { access: 'restricted' | 'workspace' | 'link'; permission: PagePermission },
) =>
  request<PageSharing>(`${BASE}/pages/${encodeURIComponent(id)}/sharing`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
export const invitePagePerson = (id: string, email: string, permission: PagePermission, message?: string) =>
  request<PageSharing>(`${BASE}/pages/${encodeURIComponent(id)}/sharing/people`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, permission, message }),
  });
export const changePagePerson = (
  id: string,
  userId: string,
  permission: PagePermission | 'remove',
) =>
  request<PageSharing>(
    `${BASE}/pages/${encodeURIComponent(id)}/sharing/people/${encodeURIComponent(userId)}`,
    {
      method: permission === 'remove' ? 'DELETE' : 'PUT',
      headers: { 'Content-Type': 'application/json' },
      ...(permission === 'remove' ? {} : { body: JSON.stringify({ permission }) }),
    },
  );
