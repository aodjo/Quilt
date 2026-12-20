/** Rows returned by the legacy relational namespace adapters. */
export interface UserRecord {
  id: string;
  username: string;
  passwordHash: string;
  mustChangePassword: boolean;
  name?: string;
  profileImage?: string;
  createdAt: number;
  updatedAt: number;
}
export interface TeamRecord {
  id: string;
  name: string;
  ownerId: string | null;
  members: string[];
  createdAt: number;
  updatedAt: number;
}
export interface InviteRecord {
  id: string;
  teamId: string;
  username: string;
  invitedBy: string;
  status: string;
  createdAt: number;
}
export interface PageRecord {
  id: string;
  title: string;
  parentId: string | null;
  type: 'doc' | 'database';
  scope: 'personal' | 'team';
  ownerId: string | null;
  teamId: string | null;
  icon?: string;
  cover?: string;
  order?: number;
  createdAt: number;
  updatedAt: number;
}
export type Namespace<T> = Record<string, T>;
export interface ProviderMessage {
  role: string;
  content: unknown;
  tool_call_id?: string;
  tool_calls?: unknown[];
}
