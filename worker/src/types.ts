/**
 * Shared types for the Quilt Worker.
 *
 * These are the contract every other module codes against: the Cloudflare
 * bindings on the left, the domain row shapes on the right. The row types
 * describe the *camelCase application shape*, not the snake_case D1 columns —
 * the mapping between the two lives in worker/src/db/ and nowhere else.
 */

import type { LinkedDatabaseViewWrite } from './lib/database-linked';
import type { DatabaseBlockWrite } from './db/database-blocks';
import type { CommentTextAnchor } from './lib/comment-text-anchor';
export type { CommentTextAnchor, CommentTextRange } from './lib/comment-text-anchor';
export type { TrashListItem, TrashPreview } from './lib/trash-types';

// ── Cloudflare bindings ──

/** Storage operations shared by R2, Durable Objects and self-hosted files. */
export interface UploadBucket {
  get(key: string): Promise<{
    body: ReadableStream; size: number; httpMetadata?: { contentType?: string }; httpEtag?: string;
  } | null>;
  put(key: string, body: ReadableStream | ArrayBuffer | Uint8Array<ArrayBuffer>,
    options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
}

export interface Bindings {
  QUILT_UPDATE_TOKEN?: string;
  QUILT_UPDATE_SOURCE?: string;
  QUILT_UPDATE_REPOSITORY?: string;
  SERVER_UPDATES?: import('./lib/server-update').ServerUpdates;
  /** D1 database holding every table in worker/migrations. */
  DB: D1Database;
  /** Cloudflare assigns one room to each plaintext document. */
  DOCUMENT_ROOMS?: DurableObjectNamespace;
  BUCKET: UploadBucket;
  /** Static asset binding serving the built SPA from client/dist. */
  ASSETS?: Fetcher;
  APPEND_LINKED_DATABASE_VIEW?: (write: LinkedDatabaseViewWrite, editorId: string) => void;
  INSERT_DATABASE_BLOCK?: (write: DatabaseBlockWrite, actor: User) => void;
  MOVE_DATABASE_SOURCE_TO_DOCUMENT?: (write: import('./db/database-source-move').DatabaseSourceMoveWrite, actor: User) => void;
  RESTORE_LIVE_DOCUMENT?: (
    pageId: string,
    content: string,
    contentUpdatedAt: number,
    actor: User,
  ) => { status: 'complete'; restored: boolean; updatedAt: number } | { status: 'conflict' } | null;

  /** Signs the session cookie. Required — the Worker rejects requests without it. */
  SESSION_SECRET?: string;
  /** Google OAuth client id. Absent means Google sign-in is disabled. */
  GOOGLE_CLIENT_ID?: string;
  /** Google OAuth client secret. Absent means Google sign-in is disabled. */
  GOOGLE_CLIENT_SECRET?: string;
  /**
   * Comma-separated Google Workspace domains permitted to auto-provision a new
   * account. Empty (the default) means SSO can sign in to existing accounts
   * only — an internal tool must not let any Google account self-register.
   */
  SSO_ALLOWED_DOMAINS?: string;
  /**
   * Optional administrator override. Otherwise resolved from the first setup.
   *
   * A missing address never grants admin access.
   */
  ADMIN_EMAIL?: string;
  /**
   * Absolute origin this deployment is reached at, e.g. http://localhost:8788.
   *
   * Only needed locally: `wrangler dev` rewrites the request URL to the first
   * configured route, so without this the OAuth redirect_uri points at
   * production. Unset in production, where the request URL is already right.
   */
  PUBLIC_ORIGIN?: string;
  /** Optional outbound form mail. FORM_EMAIL_FROM must belong to a domain verified in Resend. */
  FORM_EMAIL_FROM?: string;
  RESEND_API_KEY?: string;
  NODE_ENV?: string;
}

/** Values middleware attaches to the Hono context. */
export interface Variables {
  /** Authenticated user id, set by requireAuth. */
  userId: string;
  /** Authenticated user row, set by requireAuth so routes need no second read. */
  user: User;
  /** Session id of the current request, used to spare it from bulk revocation. */
  sessionId: string;
  /** Resolved request locale, 'ko' or 'en'. */
  locale: Locale;
  /** Translator bound to the resolved locale. */
  t: (key: string, params?: Record<string, string | number>) => string;
  workspaceId?: string;
}

export type AppEnv = { Bindings: Bindings; Variables: Variables };

// ── Domain rows ──

export type Locale = 'ko' | 'en';
export type PageScope = 'personal' | 'team';
export type PageType = 'doc' | 'database';

/**
 * An account.
 *
 * Local password hashes are stored separately and never included in a user object.
 */
export interface User {
  id: string;
  username: string;
  name: string;
  profileImage: string;
  email: string | null;
  /** Only a Google-verified email may be used to link to an existing account. */
  emailVerified: boolean;
  /** Stable Google account id; the primary match for a returning SSO user. */
  googleSub: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * User shape safe to return to a client.
 *
 * Identical to User now that no secret is stored on the row. Kept as a distinct
 * name so the sanitising call sites still read as deliberate, and so adding a
 * secret field later cannot silently start returning it.
 */
export type SafeUser = User;

export interface Page {
  workspaceId?: string | null;
  id: string;
  title: string;
  parentId: string | null;
  type: PageType;
  icon: string;
  cover: string;
  /** Missing scope means the page belongs to nobody and access is denied. */
  scope: PageScope | null;
  ownerId: string | null;
  teamId: string | null;
  order: number;
  /**
   * The page's own key, wrapped by the owner's vault key.
   *
   * Null only for a page created before encryption existed. The server stores
   * it and hands it back; it cannot open it.
   */
  wrappedKey: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PageContent {
  pageId: string;
  type: PageType;
  content: string;
  updatedAt: number;
}

export interface Comment {
  pageId: string;
  id: string;
  text: string;
  authorId: string;
  authorName: string;
  parentId: string | null;
  blockId?: string;
  textAnchor?: CommentTextAnchor;
  propertyId?: string;
  /** Present only when the current reader requests their own read state. */
  unread?: boolean;
  /** Present for eligible threads in a signed-in reader's read state. */
  muted?: boolean;
  resolved: boolean;
  createdAt: number;
  editedAt?: number;
  reactions: Reaction[];
}

export type CommentNotificationMode = 'replies' | 'all';

export interface Reaction {
  emoji: string;
  userId: string;
  userName: string;
}

export interface Team {
  workspaceId?: string | null;
  isDefault?: boolean;
  id: string;
  name: string;
  ownerId: string | null;
  members: string[];
  createdAt: number;
  updatedAt: number;
}

export interface Workspace {
  memberCount?: number;
  id: string;
  name: string;
  ownerId: string | null;
  role: 'owner' | 'member' | 'guest';
  defaultTeamId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Invite {
  id: string;
  teamId: string | null;
  username: string;
  invitedBy: string | null;
  status: 'pending' | 'accepted' | 'declined';
  createdAt: number;
}

export interface HistoryVersion {
  pageId: string;
  filename: string;
  createdAt: number;
}

/**
 * A trashed page plus everything the pages_meta delete cascade would otherwise
 * destroy. Snapshotting these is what makes trash actually reversible.
 */
export interface TrashItem {
  trashId: string;
  pageId: string;
  pageMeta: Page;
  deletedAt: number;
  comments: Comment[];
  reactions: Array<Reaction & { pageId: string; commentId: string }>;
  favorites: Array<{ userId: string; pageId: string; position: number; createdAt: number }>;
  history: Array<{ filename: string; content: string; createdAt: number }>;
}

/** The metadata a reader may use to browse or filter authenticated Trash. */
/** Session payload stored as JSON in sessions.sess. */
export interface SessionData {
  userId: string;
  locale?: Locale;
  createdAt: number;
}

// ── Config stored in app_config ──

export interface LoginBranding {
  logo: string;
  title: string;
  description: string;
}

// ── End-to-end encryption ──

/**
 * A user's key material, as stored.
 *
 * Every field is produced and consumed on the device. The Worker persists them
 * and hands them back at unlock; it has no code path that uses them, and must
 * never grow one — these values are the only thing standing between the service
 * operator and every note in the database.
 *
 * Mirrors StoredKeyMaterial in client/src/lib/crypto/keys.ts. The two must stay
 * in step, because they are the same JSON on either side of the wire.
 */
export interface StoredKeyMaterial {
  wrappedPrivateKey: string;
  /** Not secret: other users need it to share a page with this one. */
  publicKey: string;
}

/**
 * One person's copy of a page key.
 *
 * Wrapped under an ECDH secret between sharedBy and userId, so the Worker
 * relays it without being able to open it.
 */
export interface PageShare {
  pageId: string;
  userId: string;
  wrappedKey: string;
  /** Whose public key the recipient needs to derive the secret. */
  sharedBy: string | null;
}

/** How a wrapper's key-encrypting key is derived on the device. */
export type WrapperMethod = 'passkey' | 'drive' | 'recovery-key';

/**
 * One way into a vault.
 *
 * A user has several: a passkey per device, a file in their Drive app folder,
 * optionally a recovery key on paper. Each seals the same vault key under a
 * different secret, none of which the Worker ever receives.
 *
 * Mirrors VaultWrapper in client/src/lib/crypto/wrappers.ts.
 */
export interface VaultWrapper {
  id: string;
  method: WrapperMethod;
  wrappedKey: string;
  /** Re-derivation hints — a credential id, a Drive file id, a salt. Opaque. */
  metadata: Record<string, unknown>;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface SsoConfig {
  /** Missing on deployments created before local login. */
  mode?: 'local' | 'google';
  /** Google sign-in is offered only when this is true AND the secrets exist. */
  enabled: boolean;
  /**
   * Domains allowed to auto-provision. Empty means existing accounts only.
   * Checked against the Workspace `hd` claim when present, else the verified
   * email's domain.
   */
  allowedDomains: string[];
  /** Verified email addresses allowed to create an account without an invite. */
  allowedEmails: string[];
  /** Denied for new and existing accounts; the verified deployment admin is exempt. */
  blockedEmails: string[];
  blockedDomains: string[];
}
