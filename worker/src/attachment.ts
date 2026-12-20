import { createHash } from 'node:crypto';
import { MAX_UPLOAD_BYTES } from './lib/upload-format';
import type { UploadBucket } from './types';

const CHUNK = 512 * 1024;

// One private SQLite object per uploaded file. HTTP access checks remain in
// serveAuthorizedUpload, so this class is reachable only through the binding.
export class Attachment {
  constructor(private ctx: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const storage = this.ctx.storage;
    if (request.method === 'DELETE') {
      await storage.deleteAll();
      return new Response(null, { status: 204 });
    }
    const sql = storage.sql;
    if (request.method === 'PUT') {
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > MAX_UPLOAD_BYTES) return new Response(null, { status: 413 });
      const mime = request.headers.get('Content-Type') || 'application/octet-stream';
      const etag = `"${createHash('sha256').update(new Uint8Array(bytes)).digest('hex')}"`;
      storage.transactionSync(() => {
        sql.exec('CREATE TABLE IF NOT EXISTS file (size INTEGER, mime TEXT, etag TEXT)');
        sql.exec('CREATE TABLE IF NOT EXISTS chunks (part INTEGER PRIMARY KEY, payload BLOB)');
        sql.exec('DELETE FROM file');
        sql.exec('DELETE FROM chunks');
        sql.exec('INSERT INTO file VALUES (?,?,?)', bytes.byteLength, mime, etag);
        for (let i = 0; i < bytes.byteLength; i += CHUNK)
          sql.exec('INSERT INTO chunks VALUES (?,?)', i / CHUNK, bytes.slice(i, i + CHUNK));
      });
      return new Response(null, { status: 204 });
    }
    if (request.method !== 'GET') return new Response(null, { status: 405 });
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file'").toArray().length)
      return new Response(null, { status: 404 });
    const { size, mime, etag } = sql.exec<{ size: number; mime: string; etag: string }>('SELECT * FROM file').one();
    const data = new Uint8Array(size);
    let offset = 0;
    for (const { payload } of sql.exec<{ payload: ArrayBuffer }>('SELECT payload FROM chunks ORDER BY part')) {
      data.set(new Uint8Array(payload), offset);
      offset += payload.byteLength;
    }
    if (offset !== size) throw new Error('Incomplete attachment');
    return new Response(data, { headers: { 'Content-Type': mime, 'ETag': etag, 'X-Size': String(size) } });
  }
}

export function attachmentBucket(objects: DurableObjectNamespace): UploadBucket {
  const file = (key: string) => objects.get(objects.idFromName(key));
  const url = 'https://attachment/file';
  return {
    async get(key) {
      const response = await file(key).fetch(url);
      if (response.status === 404) return null;
      if (!response.ok || !response.body) throw new Error('Attachment unavailable');
      return {
        body: response.body, size: Number(response.headers.get('X-Size')),
        httpMetadata: { contentType: response.headers.get('Content-Type') ?? undefined },
        httpEtag: response.headers.get('ETag') ?? undefined,
      };
    },
    async put(key, body, options) {
      const response = await file(key).fetch(url, {
        method: 'PUT', body,
        headers: { 'Content-Type': options?.httpMetadata?.contentType || 'application/octet-stream' },
      });
      if (!response.ok) throw new Error('Attachment upload failed');
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        const response = await file(key).fetch(url, { method: 'DELETE' });
        if (!response.ok) throw new Error('Attachment removal failed');
      }
    },
  };
}
