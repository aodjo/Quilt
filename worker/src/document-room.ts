import { Buffer } from 'node:buffer';
import { Y } from '../shared/document';
import { liveMembers, type Member } from './db/live-members';
import { InvalidDocument, loadSnapshot, persistSnapshot, reconcile, type Snapshot } from './db/live-documents';
import { getPageContent } from './db/pages';
import { permissionRank, type PagePermission } from './db/permissions';
import { commitPageConversion, type Conversion } from './lib/page-conversion';
import type { Participant } from './lib/live-routing';
import type { Bindings } from './types';

const MAX_UPDATE = 1024 * 1024;
const encode = (data: Uint8Array) => Buffer.from(data).toString('base64');
interface Peer extends Participant { permission: PagePermission; revision: number }

function send(ws: WebSocket, message: object) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

/** Each instance has exactly one page. Hibernation keeps socket attachments;
 * D1 is the durable source of both the Yjs state and the ordinary document. */
export class DocumentRoom {
  private snapshot?: Snapshot;
  private tail = Promise.resolve();
  constructor(private ctx: DurableObjectState, private env: Bindings) {}

  // D1 awaits yield to other events. Serialize joins, edits and REST refreshes,
  // including the interval from validation through commit and acknowledgement.
  private serial<T>(task: () => Promise<T>) {
    const result = this.tail.then(task);
    this.tail = result.then(() => {}, () => { this.snapshot = undefined; });
    return result;
  }

  private async authorize(peer: Participant) {
    return (await liveMembers(this.env, [peer])).get(0);
  }

  private applyPermission(ws: WebSocket, peer: Peer, member?: Member) {
    if (!member) return ws.close(1008, 'Access revoked');
    if (member.permission !== peer.permission) {
      ws.serializeAttachment({ ...peer, permission: member.permission });
      send(ws, { type: 'permission', permission: member.permission });
    }
  }

  private async broadcast(update?: Uint8Array, updatedAt?: number) {
    const sockets = this.ctx.getWebSockets().filter(ws => ws.readyState === WebSocket.OPEN);
    const peers = sockets.map(ws => ws.deserializeAttachment() as Peer);
    const members = await liveMembers(this.env, peers);
    const active = new Map<WebSocket, Member>();
    sockets.forEach((ws, i) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const member = members.get(i);
      this.applyPermission(ws, peers[i]!, member);
      if (member) active.set(ws, member);
    });
    const users = [...new Map([...active.values()].map(({ id, name, username, profileImage }) =>
      [id, { id, name: name || username, profileImage }])).values()];
    const message = update && { type: 'update', update: encode(update), updatedAt };
    for (const ws of active.keys()) {
      if (message) {
        send(ws, message);
        ws.serializeAttachment({ ...ws.deserializeAttachment(), revision: updatedAt });
      } else send(ws, { type: 'presence', users });
    }
  }

  private async current(pageId: string) {
    const db = this.env.DB;
    const previous = await getPageContent(db, pageId);
    if (!previous || previous.type !== 'doc') throw new Error('Document unavailable');
    const cached = this.snapshot;
    if (!cached) this.snapshot = await loadSnapshot(db, previous);
    else if (cached.revision !== previous.updatedAt)
      this.snapshot = await reconcile(db, previous, cached.state);
    const snapshot = this.snapshot!;
    if (cached?.revision !== snapshot.revision && this.ctx.getWebSockets().some(ws =>
      (ws.deserializeAttachment() as Peer).revision !== snapshot.revision))
      await this.broadcast(snapshot.state, snapshot.revision);
    return { previous: { ...previous, content: snapshot.content }, state: snapshot.state };
  }

  fetch(request: Request) {
    return this.serial(async () => {
      const path = new URL(request.url).pathname;
      if (path === '/convert' && request.method === 'POST') {
        const input = await request.json<Conversion>();
        const response = await commitPageConversion(this.env.DB, input, false, async () => {
          // Allow the initiating editor's close frame to arrive before testing the room.
          const active = () => this.ctx.getWebSockets().some(ws => ws.readyState === WebSocket.OPEN);
          if (active()) await new Promise(resolve => setTimeout(resolve, 300));
          return !active();
        });
        if (response.ok) this.snapshot = undefined;
        return response;
      }
      if (path === '/refresh' && request.method === 'POST') {
        await this.refresh();
        return new Response(null, { status: 204 });
      }
      if (path !== '/join' || request.headers.get('Upgrade') !== 'websocket')
        return new Response(null, { status: 404 });
      const peer = JSON.parse(decodeURIComponent(request.headers.get('X-Participant')!)) as Participant;
      const member = await this.authorize(peer);
      if (!member) return new Response(null, { status: 403 });
      const { state, previous } = await this.current(peer.pageId);
      const pair = new WebSocketPair();
      const server = pair[1];
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ ...peer, permission: member.permission, revision: previous.updatedAt });
      send(server, {
        type: 'sync', permission: member.permission, updatedAt: previous.updatedAt,
        update: encode(state), vector: encode(Y.encodeStateVectorFromUpdate(state)),
      });
      await this.broadcast();
      return new Response(null, { status: 101, webSocket: pair[0] });
    });
  }

  private async refresh() {
    await this.broadcast();
    const socket = this.ctx.getWebSockets().find(ws => ws.readyState === WebSocket.OPEN);
    if (socket) await this.current((socket.deserializeAttachment() as Peer).pageId);
    else this.snapshot = undefined;
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    return this.serial(async () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (typeof message !== 'string' || message.length > MAX_UPDATE * 1.4)
        return ws.close(1008, 'Invalid collaboration message');
      let input;
      try { input = JSON.parse(message); } catch { return ws.close(1008, 'Invalid message'); }
      const peer = ws.deserializeAttachment() as Peer;
      const member = await this.authorize(peer);
      this.applyPermission(ws, peer, member);
      if (!member) return;
      if (input?.type === 'ping') {
        // A heartbeat after hibernation need not reload or retransmit an unchanged document.
        if (member.revision !== peer.revision) await this.current(peer.pageId);
        return send(ws, { type: 'pong' });
      }
      if (permissionRank(member.permission) < 3) return ws.close(1008, 'Read-only document');
      if (input?.type !== 'update' || typeof input.update !== 'string' || !Number.isSafeInteger(input.sequence))
        return ws.close(1008, 'Invalid update');
      const bytes = Buffer.from(input.update, 'base64');
      if (!bytes.length || bytes.length > MAX_UPDATE) return ws.close(1008, 'Invalid update size');
      const { previous, state } = await this.current(peer.pageId);
      const candidate = new Y.Doc();
      try {
        Y.applyUpdate(candidate, state);
        const vector = Y.encodeStateVector(candidate);
        let changed = false;
        candidate.on('update', () => { changed = true; });
        try {
          Y.applyUpdate(candidate, bytes);
          if (candidate.store.pendingStructs || candidate.store.pendingDs) throw new Error('Incomplete update');
        } catch { return ws.close(1008, 'Invalid update'); }
        if (changed) {
          this.snapshot = await persistSnapshot(this.env.DB, previous, candidate, {
            ...member, sessionId: peer.sessionId, link: peer.link,
          });
          await this.broadcast(Y.encodeStateAsUpdate(candidate, vector), this.snapshot.revision);
        }
        send(ws, { type: 'ack', sequence: input.sequence, updatedAt: this.snapshot!.revision });
      } finally {
        candidate.destroy();
      }
    }).catch(error => {
      if (error instanceof InvalidDocument) return ws.close(1008, error.message);
      // No ack on a lost race or a failed commit. Reconnect to resubmit the unacknowledged delta.
      ws.close(1011, 'Document sync interrupted');
    });
  }

  webSocketClose() {
    return this.serial(() => this.refresh());
  }

  webSocketError(ws: WebSocket) {
    ws.close(1011, 'Socket error');
    return this.webSocketClose();
  }
}
