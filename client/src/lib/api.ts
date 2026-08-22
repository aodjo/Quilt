import { getPreferredLocale } from '../i18n/locale';

const BASE = '/api';

/**
 * Minimum password length. Must stay in step with MIN_PASSWORD_LENGTH in
 * server/routes/auth.js — the server rejects anything shorter, so a smaller
 * value here only turns a clear local message into a server error.
 */
export const MIN_PASSWORD_LENGTH = 8;

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const locale = getPreferredLocale();
  const headers = new Headers(options?.headers || undefined);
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
    if (!isLoginRequest && !isOnLoginPage) {
      window.location.href = '/login';
    }
    throw new Error(message);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
}

// ── Types ──

export interface User {
  id: string;
  username: string;
  name: string;
  profileImage: string;
  createdAt: number;
  updatedAt: number;
}

export interface AdminUser {
  id: string;
  username: string;
  name: string;
  profileImage: string;
  mustChangePassword: boolean;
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
  id: string;
  title: string;
  parentId: string | null;
  type: 'doc' | 'database';
  icon: string;
  cover: string;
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

export interface TrashItem {
  trashId: string;
  title: string;
  type: string;
  icon: string;
  deletedAt: number;
}

export interface HistoryVersion {
  filename: string;
  date: string;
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
  resolved: boolean;
  reactions: Reaction[];
}

export interface DbProperty {
  id: string;
  name: string;
  type: 'title' | 'text' | 'number' | 'select' | 'date';
  options?: string[];
}

export interface DbRow {
  id: string;
  cells: Record<string, any>;
  createdAt: string;
}

export interface DbData {
  title: string;
  schema: { properties: DbProperty[] };
  rows: DbRow[];
}

// ── Auth ──

export function login(username: string, password: string) {
  return request<{ user: User; mustChangePassword: boolean }>(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
}

export function fetchMe() {
  return request<{ user: User | null; mustChangePassword?: boolean }>(`${BASE}/auth/me`);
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
  return request<{ google: boolean; clientId: string }>(`${BASE}/auth/sso-status`);
}

/**
 * Where the Google sign-in button navigates.
 *
 * This is a full page navigation rather than a fetch: the OAuth flow redirects
 * to Google and back, which XHR cannot follow.
 */
export const GOOGLE_SIGN_IN_URL = `${BASE}/auth/google`;

export function changePassword(currentPassword: string, newPassword: string) {
  return request<{ success: boolean }>(`${BASE}/auth/change-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

export function updateProfile(fields: { name?: string; profileImage?: string }) {
  return request<{ user: User }>(`${BASE}/auth/profile`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  });
}

export function uploadFile(file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<{ url: string }>(`${BASE}/upload`, {
    method: 'POST',
    body: form,
  });
}

export function logout() {
  return request<{ success: boolean }>(`${BASE}/auth/logout`, { method: 'POST' });
}

export function fetchAdminOverview() {
  return request<AdminOverview>(`${BASE}/auth/admin/overview`);
}

export function fetchAdminUsers() {
  return request<{ users: AdminUser[] }>(`${BASE}/auth/admin/users`);
}

export function createAdminUser(payload: { username: string; password: string; name?: string }) {
  return request<{ user: AdminUser }>(`${BASE}/auth/admin/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function resetAdminUserPassword(userId: string, password: string) {
  return request<{ success: boolean }>(`${BASE}/auth/admin/users/${userId}/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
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
 * Google sign-in policy.
 *
 * `allowedDomains` governs who may get an account created for them on first
 * sign-in. An empty list means nobody: SSO can then only sign in to accounts
 * that already exist, which is the safe default for an internal workspace.
 */
export interface SsoConfig {
  enabled: boolean;
  allowedDomains: string[];
}

export function fetchAdminSsoConfig() {
  return request<{ config: SsoConfig }>(`${BASE}/auth/admin/sso-config`);
}

export function setAdminSsoConfig(payload: SsoConfig) {
  return request<{ config: SsoConfig }>(`${BASE}/auth/admin/sso-config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

// ── Pages ──

export interface FetchPagesResult {
  tree: {
    personal: TreeNode[];
    teams: Record<string, TreeNode[]>;
  };
  favorites: string[];
  teams: Team[];
}

export function fetchPages() {
  return request<FetchPagesResult>(`${BASE}/pages`);
}

export function fetchPage(id: string) {
  return request<Page & { content: string }>(`${BASE}/pages/${id}`);
}

export function createPage(opts: { parentId?: string | null; type?: string; scope?: string; teamId?: string | null }) {
  return request<Page>(`${BASE}/pages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      parentId: opts.parentId || null,
      type: opts.type || 'doc',
      scope: opts.scope || 'personal',
      teamId: opts.teamId || null,
    }),
  });
}

export function updatePage(id: string, fields: Partial<Pick<Page, 'title' | 'icon' | 'cover' | 'parentId'>>) {
  return request<Page>(`${BASE}/pages/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  });
}

export function saveContent(id: string, content: string) {
  return request<{ success: boolean }>(`${BASE}/pages/${id}/content`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
}

export function deletePage(id: string) {
  return request<{ success: boolean }>(`${BASE}/pages/${id}`, { method: 'DELETE' });
}

export function reorderPage(id: string, parentId: string | null, order: number) {
  return request<{ success: boolean }>(`${BASE}/pages/${id}/reorder`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentId, order }),
  });
}

// ── Search ──

export function search(query: string) {
  return request<{ results: { id: string; title: string; type: string; icon: string; snippet: string }[] }>(
    `${BASE}/search?q=${encodeURIComponent(query)}`
  );
}

export function searchUsers(query: string) {
  return request<{ users: { id: string; username: string; name: string }[] }>(
    `${BASE}/users/search?q=${encodeURIComponent(query)}`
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

export function fetchDatabase(id: string) {
  return request<DbData>(`${BASE}/database/${id}`);
}

export function saveDatabase(id: string, data: DbData) {
  return request<{ success: boolean }>(`${BASE}/database/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

export function addDatabaseRow(id: string, cells: Record<string, any> = {}) {
  return request<{ success: boolean; row: DbRow }>(`${BASE}/database/${id}/row`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cells }),
  });
}

export function updateDatabaseRow(id: string, rowId: string, cells: Record<string, any>) {
  return request<{ success: boolean; row: DbRow }>(`${BASE}/database/${id}/row/${rowId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cells }),
  });
}

export function deleteDatabaseRow(id: string, rowId: string) {
  return request<{ success: boolean }>(`${BASE}/database/${id}/row/${rowId}`, {
    method: 'DELETE',
  });
}

// ── Trash ──

export function fetchTrash() {
  return request<{ items: TrashItem[] }>(`${BASE}/trash`);
}

export function restoreTrash(trashId: string) {
  return request<{ success: boolean; page: Page }>(`${BASE}/trash/${trashId}/restore`, { method: 'POST' });
}

export function permanentDeleteTrash(trashId: string) {
  return request<{ success: boolean }>(`${BASE}/trash/${trashId}`, { method: 'DELETE' });
}

export function emptyTrash() {
  return request<{ success: boolean }>(`${BASE}/trash`, { method: 'DELETE' });
}

// ── History ──

export function fetchHistory(pageId: string) {
  return request<{ versions: HistoryVersion[] }>(`${BASE}/history/${pageId}`);
}

export function fetchHistoryVersion(pageId: string, filename: string) {
  return request<{ content: string; filename: string }>(`${BASE}/history/${pageId}/version/${filename}`);
}

// ── Comments ──

export function fetchComments(pageId: string) {
  return request<{ comments: Comment[] }>(`${BASE}/comments/${pageId}`);
}

export function addComment(pageId: string, text: string, parentId?: string | null) {
  return request<{ success: boolean; comment: Comment }>(`${BASE}/comments/${pageId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, parentId: parentId || null }),
  });
}

export function reactComment(pageId: string, commentId: string, emoji: string) {
  return request<{ success: boolean; comment: Comment }>(`${BASE}/comments/${pageId}/${commentId}/react`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ emoji }),
  });
}

export function resolveComment(pageId: string, commentId: string) {
  return request<{ success: boolean; comment: Comment }>(`${BASE}/comments/${pageId}/${commentId}/resolve`, {
    method: 'PUT',
  });
}

export function deleteComment(pageId: string, commentId: string) {
  return request<{ success: boolean }>(`${BASE}/comments/${pageId}/${commentId}`, { method: 'DELETE' });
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
  return request<{ success: boolean; team: Team }>(`${BASE}/invites/${inviteId}/accept`, { method: 'POST' });
}

export function declineInvite(inviteId: string) {
  return request<{ success: boolean }>(`${BASE}/invites/${inviteId}/decline`, { method: 'POST' });
}
