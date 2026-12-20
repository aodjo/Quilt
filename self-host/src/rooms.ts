import { WebSocket, WebSocketServer } from 'ws';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { User } from '../../worker/src/types';
import type { PagePermission } from '../../worker/src/db/permissions';
import { recordWorkspaceActivity, workspaceActivityActor } from '../../worker/src/db/workspace-activity';
import { recordPageEditor } from '../../worker/src/db/page-editors';
import { databaseBlockStatements, type DatabaseBlockWrite } from '../../worker/src/db/database-blocks';
import { linkedViewDocumentAccess, linkedViewDocumentAccessValues } from '../../worker/src/db/linked-views';
import { DatabaseSourceMoveConflict, databaseSourceMoveStatements, type DatabaseSourceMoveWrite } from '../../worker/src/db/database-source-move';
import {
  DatabaseBlockConflict, insertDatabaseBlock, readDatabaseBlockDocument,
} from '../../worker/src/lib/database-block';
import { parseContent, isParseError } from '../../client/src/lib/editor/serialization';
import {
  Y,
  initializeDocument,
  readBlocks,
  applyBlocks,
  captureDocument,
} from '../../worker/shared/document';
import type { SqliteDatabase } from './storage';
import type { Block } from '../../client/src/lib/editor/types';
import {
  appendLinkedViewBlock, LINKED_VIEW_INSERT, linkedViewInsertValues, type LinkedDatabaseViewWrite,
} from '../../worker/src/lib/database-linked';

const MAX_UPDATE = 1024 * 1024;
type AuthorizedUser = User & { pagePermission?: PagePermission };
interface Peer {
  socket: WebSocket;
  user: AuthorizedUser;
  request: Request;
}
interface Room {
  pageId: string;
  doc: Y.Doc;
  peers: Set<Peer>;
  pending: number;
  idle?: ReturnType<typeof setTimeout>;
}
interface DocumentWrite {
  additionalWrite?: () => void;
  actor?: User;
  editorId?: string;
  retainPrevious?: boolean;
}
export class Rooms {
  private closed = false;
  private pendingAuthorization = new Set<Promise<AuthorizedUser | null>>();
  private rooms = new Map<string, Room>();
  private conversions = new Set<string>();
  private server = new WebSocketServer({
    noServer: true,
    maxPayload: Math.ceil(MAX_UPDATE * 1.4),
    perMessageDeflate: false,
  });
  constructor(
    private db: SqliteDatabase,
    private checkAuthorization: (
      request: Request,
      pageId: string,
    ) => Promise<AuthorizedUser | null>,
  ) {}
  private async authorize(request: Request, pageId: string) {
    if (this.closed) return null;
    const pending = this.checkAuthorization(request, pageId);
    this.pendingAuthorization.add(pending);
    try {
      return await pending;
    } finally {
      this.pendingAuthorization.delete(pending);
    }
  }
  has(pageId: string) {
    return (
      this.rooms.has(pageId) ||
      !!this.db.sqlite.prepare('SELECT 1 FROM collaborative_documents WHERE page_id=?').get(pageId)
    );
  }
  async beginDatabaseConversion(pageId: string): Promise<boolean> {
    if (this.conversions.has(pageId)) return false;
    this.conversions.add(pageId);
    const deadline = Date.now() + 300;
    while (true) {
      const room = this.rooms.get(pageId);
      const active =
        room &&
        ([...room.peers].some((peer) => peer.socket.readyState === WebSocket.OPEN) ||
          room.pending > 0);
      if (!active) return true;
      if (Date.now() >= deadline) {
        this.conversions.delete(pageId);
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  endDatabaseConversion(pageId: string) {
    this.conversions.delete(pageId);
  }
  retire(pageId: string) {
    const room = this.rooms.get(pageId);
    if (!room) return;
    clearTimeout(room.idle);
    this.rooms.delete(pageId);
    for (const peer of room.peers) peer.socket.close(1008, 'Page became a database');
    room.doc.destroy();
  }
  private editedAt(pageId: string) {
    return Number(
      this.db.sqlite.prepare('SELECT updated_at FROM pages_meta WHERE id=?').get(pageId)
        ?.updated_at ?? 0,
    );
  }
  private open(pageId: string, persistInitial = true): Room {
    let room = this.rooms.get(pageId);
    if (room) {
      clearTimeout(room.idle);
      return room;
    }
    const page = this.db.sqlite
      .prepare('SELECT type, wrapped_key FROM pages_meta WHERE id=?')
      .get(pageId);
    if (!page || page.type !== 'doc' || page.wrapped_key)
      throw new Error('This document cannot use server-side collaboration');
    const doc = new Y.Doc();
    const state = this.db.sqlite
      .prepare('SELECT state FROM collaborative_documents WHERE page_id=?')
      .get(pageId);
    if (state) Y.applyUpdate(doc, state.state as Uint8Array, 'load');
    else {
      const content = this.db.sqlite
        .prepare('SELECT content FROM page_content WHERE page_id=?')
        .get(pageId)?.content;
      const raw = typeof content === 'string' ? content : '';
      const blocks = persistInitial ? parseContent(raw) : readDatabaseBlockDocument(raw);
      if (isParseError(blocks)) throw new Error('Stored document cannot be parsed');
      initializeDocument(doc, blocks);
      if (persistInitial) this.persist(pageId, doc, false);
    }
    room = { pageId, doc, peers: new Set(), pending: 0 };
    if (persistInitial) this.rooms.set(pageId, room);
    return room;
  }
  private persist(
    pageId: string,
    doc: Y.Doc,
    recordEdit = true,
    { additionalWrite, actor, editorId = actor?.id, retainPrevious }: DocumentWrite = {},
  ) {
    // Two users can each delete a different last block from the same baseline.
    // Keep the merged document editable even when their deletions remove all roots.
    if (!readBlocks(doc).length) initializeDocument(doc, parseContent(''));
    const content = JSON.stringify(readBlocks(doc));
    const state = Y.encodeStateAsUpdate(doc);
    const previous = this.db.sqlite
      .prepare('SELECT content, updated_at FROM page_content WHERE page_id=?')
      .get(pageId);
    const changed = previous?.content !== content;
    const now = Math.max(Date.now(), Number(previous?.updated_at ?? 0) + 1);
    const contentUpdatedAt = changed && recordEdit ? now : Number(previous?.updated_at ?? now);
    if (state.byteLength > 8 * 1024 * 1024 || content.length > 4 * 1024 * 1024)
      throw new Error('Collaborative document size limit exceeded');
    this.db.atomic(() => {
      const page = this.db.sqlite
        .prepare('SELECT type,wrapped_key FROM pages_meta WHERE id=?')
        .get(pageId);
      if (!page || page.type !== 'doc' || page.wrapped_key)
        throw new Error('The page is no longer an editable document');
      additionalWrite?.();
      this.db.sqlite
        .prepare(
          'INSERT INTO collaborative_documents VALUES (?,?,?) ON CONFLICT(page_id) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at',
        )
        .run(pageId, state, now);
      if (changed) {
        this.db.sqlite
          .prepare(
            "INSERT INTO page_content VALUES (?,'doc',?,?) ON CONFLICT(page_id) DO UPDATE SET content=excluded.content, updated_at=excluded.updated_at",
          )
          .run(pageId, content, contentUpdatedAt);
        if (recordEdit) {
          this.db.sqlite.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=?').run(now, pageId);
          if (editorId) recordPageEditor(this.db, pageId, editorId, now).execute();
          if (actor) recordWorkspaceActivity(this.db, {
            ...workspaceActivityActor(actor), pageId, kind: 'pageEdited', createdAt: now,
          }).execute();
        }
      }
      const last = this.db.sqlite
        .prepare('SELECT MAX(created_at) AS created FROM page_history WHERE page_id=?')
        .get(pageId);
      const automaticSnapshot = !last?.created || (changed && now - Number(last.created) >= 30000);
      // Restore keeps the displaced content, even during the normal snapshot cooldown.
      const snapshot = retainPrevious
        ? (changed && previous ? String(previous.content) : null)
        : (automaticSnapshot ? content : null);
      if (snapshot !== null) {
        this.db.sqlite
          .prepare('INSERT INTO page_history VALUES (?,?,?,?)')
          .run(pageId, `${now}-${crypto.randomUUID()}.json`, snapshot, now);
        this.db.sqlite
          .prepare(
            'DELETE FROM page_history WHERE page_id=? AND filename NOT IN (SELECT filename FROM page_history WHERE page_id=? ORDER BY created_at DESC, filename DESC LIMIT 20)',
          )
          .run(pageId, pageId);
      }
    });
    return contentUpdatedAt;
  }
  /** Called only after the REST revision precondition has passed. */
  replace(pageId: string, content: string, actor: User) {
    const blocks = parseContent(content);
    if (isParseError(blocks)) throw new Error('Invalid document');
    this.writeBlocks(this.open(pageId), blocks, { actor });
  }
  restoreVersion(pageId: string, content: string, expected: number, actor: User) {
    if (this.conversions.has(pageId)) return { status: 'conflict' } as const;
    if (!this.has(pageId)) return null;
    const current = this.db.sqlite
      .prepare("SELECT updated_at FROM page_content WHERE page_id=? AND type='doc'")
      .get(pageId);
    if (current?.updated_at !== expected) return { status: 'conflict' } as const;
    const updatedAt = this.writeBlocks(this.open(pageId), parseContent(content), {
      actor,
      retainPrevious: true,
    });
    return { status: 'complete', restored: updatedAt !== expected, updatedAt } as const;
  }
  appendLinkedView(write: LinkedDatabaseViewWrite, editorId: string) {
    if (this.conversions.has(write.pageId)) throw new Error('The destination is changing type');
    const existing = this.rooms.get(write.pageId);
    const room = this.open(write.pageId, false);
    try {
      this.writeBlocks(room, appendLinkedViewBlock(readBlocks(room.doc), write.id, write.anchorId), {
        editorId,
        additionalWrite: () => {
          const source = this.db.sqlite.prepare(`SELECT 1 WHERE ${linkedViewDocumentAccess}`)
            .get(...linkedViewDocumentAccessValues(write, editorId));
          if (!source) throw new Error('The source database is unavailable');
          this.db.sqlite.prepare(LINKED_VIEW_INSERT).run(...linkedViewInsertValues(write));
        },
      });
      if (!existing) this.rooms.set(write.pageId, room);
    } catch (error) {
      if (existing) this.scheduleIdle(room);
      else {
        clearTimeout(room.idle);
        room.doc.destroy();
      }
      throw error;
    }
  }
  insertDatabaseBlock(write: DatabaseBlockWrite, actor: User) {
    const { pageId } = write;
    if (this.conversions.has(pageId)) throw new DatabaseBlockConflict('The document is changing type');
    const statement = this.db.sqlite.prepare(
      "SELECT content,updated_at FROM page_content WHERE page_id=? AND type='doc'",
    );
    const expected = statement.get(pageId);
    if (!expected) throw new DatabaseBlockConflict('The document cannot be read');
    const existing = this.rooms.get(pageId);
    const synchronized = this.has(pageId);
    const room = this.open(pageId, false);
    try {
      if (room.pending > 0) throw new DatabaseBlockConflict('The document is still syncing');
      const current = readBlocks(room.doc);
      if (synchronized && JSON.stringify(current) !== expected.content)
        throw new DatabaseBlockConflict('The document changed during insertion');
      const blocks = insertDatabaseBlock(current, write);
      this.writeBlocks(room, blocks, {
        actor,
        additionalWrite: () => {
          const current = statement.get(pageId);
          if (!current || current.content !== expected.content || current.updated_at !== expected.updated_at)
            throw new DatabaseBlockConflict('The document changed during insertion');
          const now = Math.max(Date.now(), Number(expected.updated_at) + 1);
          for (const change of databaseBlockStatements(this.db, write, actor, now)) change.execute();
        },
      });
      if (!existing) this.rooms.set(pageId, room);
    } catch (error) {
      if (existing) this.scheduleIdle(room);
      else {
        clearTimeout(room.idle);
        room.doc.destroy();
      }
      throw error;
    }
  }
  moveDatabaseSourceToDocument(write: DatabaseSourceMoveWrite, actor: User) {
    const pageId = write.destination.id;
    if (!write.destinationBlocks || this.conversions.has(pageId))
      throw new DatabaseSourceMoveConflict('The destination document changed');
    const existing = this.rooms.get(pageId);
    const synchronized = this.has(pageId);
    const room = this.open(pageId, false);
    try {
      if (room.pending > 0 || (synchronized && JSON.stringify(readBlocks(room.doc)) !== write.destinationContent.content))
        throw new DatabaseSourceMoveConflict('The destination document is still syncing');
      this.writeBlocks(room, write.destinationBlocks, {
        actor,
        additionalWrite: () => {
          const now = Math.max(Date.now(), write.destinationContent.updatedAt + 1);
          for (const statement of databaseSourceMoveStatements(this.db, write, actor, now)) statement.execute();
        },
      });
      if (!existing) this.rooms.set(pageId, room);
    } catch (error) {
      if (existing) this.scheduleIdle(room);
      else {
        clearTimeout(room.idle);
        room.doc.destroy();
      }
      throw error;
    }
  }
  private scheduleIdle(room: Room) {
    if (room.peers.size) return;
    clearTimeout(room.idle);
    room.idle = setTimeout(() => {
      if (!room.peers.size && this.rooms.get(room.pageId) === room) {
        this.rooms.delete(room.pageId);
        room.doc.destroy();
      }
    }, 30000);
    room.idle.unref();
  }
  private writeBlocks(room: Room, blocks: Block[], options: DocumentWrite) {
    const { pageId } = room;
    const candidate = new Y.Doc();
    try {
      Y.applyUpdate(candidate, Y.encodeStateAsUpdate(room.doc));
      applyBlocks(candidate, captureDocument(candidate), blocks, 'rest');
      const contentUpdatedAt = this.persist(pageId, candidate, true, options);
      const updatedAt = this.editedAt(pageId);
      const update = Y.encodeStateAsUpdate(candidate, Y.encodeStateVector(room.doc));
      Y.applyUpdate(room.doc, update, 'rest');
      for (const peer of room.peers)
        if (peer.socket.readyState === WebSocket.OPEN) {
          // Authorize before transmitting each new revision, including REST edits.
          void this.authorize(peer.request, pageId).then((user) => {
            if (!user) peer.socket.close(1008, 'Access revoked');
            else if (peer.socket.readyState === WebSocket.OPEN)
              peer.socket.send(
                JSON.stringify({
                  type: 'update',
                  updatedAt,
                  update: Buffer.from(update).toString('base64'),
                }),
              );
          });
        }
      return contentUpdatedAt;
    } finally {
      candidate.destroy();
      this.scheduleIdle(room);
    }
  }
  attach(server: Server, origin: string) {
    server.on('upgrade', (request, socket, head) => {
      void this.upgrade(request, socket, head, origin);
    });
  }
  private async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, origin: string) {
    const reject = (status: number) => {
      socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`);
    };
    try {
      const url = new URL(request.url ?? '/', origin),
        match = /^\/api\/collaboration\/([^/]+)$/.exec(url.pathname);
      if (!match || request.headers.origin !== origin) return reject(403);
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers))
        if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      const req = new Request(url, { headers }),
        pageId = decodeURIComponent(match[1]);
      const user = await this.authorize(req, pageId);
      if (!user) return reject(403);
      if (this.conversions.has(pageId)) return reject(409);
      const room = this.open(pageId);
      this.server.handleUpgrade(request, socket, head, (ws) => {
        const peer = { socket: ws, user, request: req };
        room.peers.add(peer);
        ws.send(
          JSON.stringify({
            type: 'sync',
            updatedAt: this.editedAt(pageId),
            permission: user.pagePermission,
            update: Buffer.from(Y.encodeStateAsUpdate(room.doc)).toString('base64'),
            vector: Buffer.from(Y.encodeStateVector(room.doc)).toString('base64'),
          }),
        );
        this.presence(room);
        let chain = Promise.resolve();
        ws.on('message', (data) => {
          room.pending++;
          chain = chain
            .then(async () => {
              const currentUser = await this.authorize(req, pageId);
              if (!currentUser) {
                ws.close(1008, 'Access revoked');
                return;
              }
              const message = JSON.parse(data.toString());
              if (message.type === 'ping') {
                ws.send('{"type":"pong"}');
                return;
              }
              if (
                currentUser.pagePermission === 'view' ||
                currentUser.pagePermission === 'comment'
              ) {
                ws.close(1008, 'Read-only document');
                return;
              }
              if (
                message.type !== 'update' ||
                typeof message.update !== 'string' ||
                message.update.length > MAX_UPDATE * 1.4
              )
                throw new Error('Invalid collaboration message');
              const update = Buffer.from(message.update, 'base64');
              if (update.byteLength > MAX_UPDATE) throw new Error('Update too large');
              // Validate and durably commit a candidate before touching the live room.
              const candidate = new Y.Doc();
              let accepted: Uint8Array;
              try {
                Y.applyUpdate(candidate, Y.encodeStateAsUpdate(room.doc));
                Y.applyUpdate(candidate, update);
                this.persist(pageId, candidate, true, { actor: currentUser });
                accepted = Y.encodeStateAsUpdate(candidate, Y.encodeStateVector(room.doc));
                Y.applyUpdate(room.doc, accepted, ws);
              } finally {
                candidate.destroy();
              }
              const updatedAt = this.editedAt(pageId);
              for (const other of room.peers) {
                if (other.socket.readyState !== WebSocket.OPEN) continue;
                if (!(await this.authorize(other.request, pageId))) {
                  other.socket.close(1008, 'Access revoked');
                  continue;
                }
                other.socket.send(
                  JSON.stringify({
                    type: 'update',
                    updatedAt,
                    update: Buffer.from(accepted).toString('base64'),
                  }),
                );
              }
              if (ws.readyState === WebSocket.OPEN)
                ws.send(JSON.stringify({ type: 'ack', updatedAt, sequence: message.sequence }));
            })
            .catch((error) => {
              console.error(
                '[collaboration]',
                error instanceof Error ? error.message : 'Invalid update',
              );
              ws.close(1008, 'Document update rejected');
            })
            .finally(() => {
              room.pending--;
            });
        });
        ws.on('error', () => ws.close());
        ws.on('close', () => {
          room.peers.delete(peer);
          this.presence(room);
          this.scheduleIdle(room);
        });
      });
    } catch {
      reject(400);
    }
  }
  private async permittedPeers(room: Room): Promise<Peer[]> {
    const peers = await Promise.all(
      [...room.peers].map(async (peer) => {
        if (peer.socket.readyState !== WebSocket.OPEN) return null;
        try {
          const user = await this.authorize(peer.request, room.pageId);
          if (user) {
            peer.user = user;
            peer.socket.send(
              JSON.stringify({ type: 'permission', permission: user.pagePermission }),
            );
            return peer;
          }
        } catch {
          /* An authorization failure must not leave a connection open. */
        }
        peer.socket.close(1008, 'Access revoked');
        return null;
      }),
    );
    return peers.filter((peer): peer is Peer => peer !== null);
  }
  async revalidate() {
    for (const room of this.rooms.values()) await this.permittedPeers(room);
  }
  private presence(room: Room) {
    if (this.closed) return;
    void this.permittedPeers(room).then((peers) => {
      const users = [
        ...new Map(
          peers.map((p) => [
            p.user.id,
            {
              id: p.user.id,
              name: p.user.name || p.user.username,
              profileImage: p.user.profileImage,
            },
          ]),
        ).values(),
      ];
      for (const peer of peers)
        if (peer.socket.readyState === WebSocket.OPEN)
          peer.socket.send(JSON.stringify({ type: 'presence', users }));
    });
  }
  async close() {
    this.closed = true;
    for (const room of this.rooms.values()) {
      clearTimeout(room.idle);
      for (const peer of room.peers) peer.socket.close(1001, 'Server shutting down');
      room.doc.destroy();
    }
    this.rooms.clear();
    this.server.close();
    await Promise.allSettled([...this.pendingAuthorization]);
  }
}
