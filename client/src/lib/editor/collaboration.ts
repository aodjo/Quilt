import type { Block } from './types';
import {
  Y,
  LOCAL_EDIT,
  applyBlocks,
  captureDocument,
  readBlocks,
  type DocumentSnapshot,
} from '../../../../self-host/shared/document';

const REMOTE = Symbol('remote');
export interface CollaborationState {
  updatedAt?: number;
  permission?: 'full' | 'edit' | 'comment' | 'view';
  connected: boolean;
  synced: boolean;
  pending: boolean;
  users: Array<{ id: string; name: string; profileImage?: string }>;
  error: string | null;
}
/** A room owns saving; ordinary whole-page PUTs are disabled while it is active. */
export class CollaborationClient {
  readonly doc = new Y.Doc();
  private snapshot: DocumentSnapshot = { blocks: [], leaves: new Map() };
  private undoManager = new Y.UndoManager(this.doc.getMap('blocks'), {
    trackedOrigins: new Set([LOCAL_EDIT]),
    captureTimeout: 500,
  });
  private listeners = new Set<() => void>();
  private stateListeners = new Set<(state: CollaborationState) => void>();
  private socket: WebSocket | null = null;
  private retry?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private attempts = 0;
  private sequence = 0;
  private released = false;
  private destroyed = false;
  private readyForUpdates = false;
  private pageId: string;
  private publicLink: boolean;
  state: CollaborationState = {
    connected: false,
    synced: false,
    pending: false,
    users: [],
    error: null,
  };
  constructor(pageId: string, publicLink = false) {
    this.publicLink = publicLink;
    this.pageId = pageId;
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE) this.sendState(update);
      for (const listener of this.listeners) listener();
    });
    window.addEventListener('beforeunload', this.beforeUnload);
    this.connect();
  }
  private beforeUnload = (event: BeforeUnloadEvent) => {
    if (this.state.pending) {
      event.preventDefault();
      event.returnValue = '';
    }
  };
  getBlocks(): Block[] {
    this.snapshot = captureDocument(this.doc);
    return this.snapshot.blocks;
  }
  /** Read chrome state without replacing the editor's composition/relative-position baseline. */
  peekBlocks(): Block[] {
    return readBlocks(this.doc);
  }
  edit(blocks: Block[]) {
    applyBlocks(this.doc, this.snapshot, blocks);
  }
  undo() {
    this.undoManager.undo();
  }
  redo() {
    this.undoManager.redo();
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  onState(listener: (state: CollaborationState) => void) {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => {
      this.stateListeners.delete(listener);
    };
  }
  private update(state: Partial<CollaborationState>) {
    this.state = { ...this.state, ...state };
    for (const listener of this.stateListeners) listener(this.state);
  }
  private sendState(update: Uint8Array) {
    if (this.state.permission === 'view' || this.state.permission === 'comment') {
      this.update({ pending: false });
      return;
    }
    this.update({ pending: true });
    if (this.socket?.readyState !== WebSocket.OPEN || !this.readyForUpdates) return;
    const bytes = update;
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192)
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    this.socket.send(
      JSON.stringify({ type: 'update', update: btoa(binary), sequence: ++this.sequence }),
    );
  }
  private connect() {
    if (this.destroyed) return;
    this.readyForUpdates = false;
    const url = new URL(`/api/collaboration/${encodeURIComponent(this.pageId)}`, location.origin);
    if (this.publicLink) url.searchParams.set('link', '1');
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    this.socket = socket;
    let handshake = false;
    socket.onopen = () => {
      this.attempts = 0;
      this.update({ connected: true, error: null });
      this.heartbeat = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send('{"type":"ping"}');
      }, 15000);
    };
    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        if (
          ['sync', 'update', 'ack'].includes(message.type) &&
          typeof message.updatedAt === 'number' &&
          Number.isFinite(message.updatedAt)
        )
          this.update({ updatedAt: message.updatedAt });
        if (message.type === 'sync' || message.type === 'update') {
          const bytes = Uint8Array.from(atob(message.update), (ch) => ch.charCodeAt(0));
          Y.applyUpdate(this.doc, bytes, REMOTE);
          if (message.type === 'sync') {
            handshake = true;
            this.readyForUpdates = true;
            this.update({ synced: true, permission: message.permission });
            const vector = Uint8Array.from(atob(message.vector), (ch) => ch.charCodeAt(0));
            this.sendState(Y.encodeStateAsUpdate(this.doc, vector));
          }
        } else if (message.type === 'permission') {
          if (message.permission !== this.state.permission) {
            this.update({ permission: message.permission, pending: false });
            window.dispatchEvent(new Event('quilt:page-permissions'));
          }
        } else if (message.type === 'presence') this.update({ users: message.users });
        else if (message.type === 'ack' && message.sequence === this.sequence) {
          this.update({ pending: false });
          if (this.released) this.destroy();
        }
      } catch {
        this.update({ error: 'Invalid document update' });
        socket.close();
      }
    };
    socket.onclose = (event) => {
      clearInterval(this.heartbeat);
      this.update({ connected: false, users: [] });
      if (this.destroyed) return;
      if (event.code === 1008 || (!handshake && ++this.attempts >= 5)) {
        if (event.code === 1008) {
          window.dispatchEvent(new Event('quilt:workspace-revoked'));
          window.dispatchEvent(new Event('quilt:page-permissions'));
        }
        this.update({
          error: 'Collaboration access was rejected. Reload the page after checking your access.',
        });
        return;
      }
      this.retry = setTimeout(() => this.connect(), Math.min(10000, 500 * 2 ** this.attempts++));
    };
    socket.onerror = () => this.update({ connected: false });
  }
  release() {
    this.released = true;
    if (!this.state.pending) this.destroy();
  }
  private destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this.retry);
    clearInterval(this.heartbeat);
    window.removeEventListener('beforeunload', this.beforeUnload);
    this.socket?.close();
    this.undoManager.destroy();
    this.doc.destroy();
  }
}
