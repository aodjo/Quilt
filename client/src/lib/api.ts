const BASE = '/api';

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'include', ...options });
  if (res.status === 401) {
    window.location.href = '/login';
    throw new Error('Unauthorized');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
}

// ── Types ──

export interface Page {
  id: string;
  title: string;
  parentId: string | null;
  type: 'doc' | 'database';
  icon: string;
  cover: string;
  favorite: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface TreeNode extends Page {
  children: TreeNode[];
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

export interface Comment {
  id: string;
  text: string;
  author: string;
  createdAt: number;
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

// ── Pages ──

export function fetchPages() {
  return request<{ tree: TreeNode[] }>(`${BASE}/pages`);
}

export function fetchPage(id: string) {
  return request<Page & { content: string }>(`${BASE}/pages/${id}`);
}

export function createPage(parentId?: string | null, type?: string) {
  return request<Page>(`${BASE}/pages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentId: parentId || null, type: type || 'doc' }),
  });
}

export function updatePage(id: string, fields: Partial<Pick<Page, 'title' | 'icon' | 'cover' | 'favorite' | 'parentId'>>) {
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

// ── Search ──

export function search(query: string) {
  return request<{ results: { id: string; title: string; type: string; icon: string; snippet: string }[] }>(
    `${BASE}/search?q=${encodeURIComponent(query)}`
  );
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

export function addComment(pageId: string, text: string, author?: string) {
  return request<{ success: boolean; comment: Comment }>(`${BASE}/comments/${pageId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, author }),
  });
}

export function deleteComment(pageId: string, commentId: string) {
  return request<{ success: boolean }>(`${BASE}/comments/${pageId}/${commentId}`, { method: 'DELETE' });
}

// ── Auth ──

export function fetchMe() {
  return request<{ user: any | null }>(`${BASE}/auth/me`);
}

export function logout() {
  return request<{ success: boolean }>(`${BASE}/auth/logout`, { method: 'POST' });
}
