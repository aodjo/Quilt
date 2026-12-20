import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { readFile, unlink, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { formUploadName } from '../../worker/src/lib/database-form-files';

/** D1's used subset, backed by the same SQLite schema and atomic batches. */
export class SqliteDatabase {
  readonly sqlite: DatabaseSync;
  constructor(path: string, migrations: string) {
    this.sqlite = new DatabaseSync(path);
    this.sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    this.sqlite.exec(
      'CREATE TABLE IF NOT EXISTS quilt_migrations(name TEXT PRIMARY KEY, sha256 TEXT NOT NULL)',
    );
    for (const name of readdirSync(migrations)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      const sql = readFileSync(join(migrations, name), 'utf8');
      const sha = createHash('sha256').update(sql).digest('hex');
      const applied = this.sqlite
        .prepare('SELECT sha256 FROM quilt_migrations WHERE name=?')
        .get(name);
      if (applied) {
        if (applied.sha256 !== sha) throw new Error(`Applied migration changed: ${name}`);
        continue;
      }
      this.atomic(() => {
        this.sqlite.exec(sql);
        this.sqlite.prepare('INSERT INTO quilt_migrations VALUES (?,?)').run(name, sha);
      });
    }
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS collaborative_documents (
        page_id TEXT PRIMARY KEY REFERENCES pages_meta(id) ON DELETE CASCADE,
        state BLOB NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS published_pages (
        page_id TEXT PRIMARY KEY REFERENCES pages_meta(id) ON DELETE CASCADE,
        slug TEXT UNIQUE NOT NULL, published_by TEXT NOT NULL,
        title TEXT NOT NULL, content TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
    `);
  }
  atomic<T>(fn: () => T): T {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
  prepare(sql: string): SqliteStatement {
    return new SqliteStatement(this, sql);
  }
  async batch(statements: SqliteStatement[]) {
    return this.atomic(() => statements.map((s) => s.execute()));
  }
  binding(): D1Database {
    return this as unknown as D1Database;
  }
  close() {
    this.sqlite.close();
  }
}

class SqliteStatement {
  private values: SQLInputValue[] = [];
  constructor(
    private db: SqliteDatabase,
    private sql: string,
  ) {}
  bind(...values: unknown[]) {
    const bound = new SqliteStatement(this.db, this.sql);
    bound.values = values.map((value) => {
      if (
        value === null ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'bigint' ||
        value instanceof Uint8Array
      )
        return value;
      if (value instanceof ArrayBuffer) return new Uint8Array(value);
      throw new Error('Unsupported SQLite binding');
    });
    return bound;
  }
  execute() {
    const statement = this.db.sqlite.prepare(this.sql);
    const rows = statement.columns().length ? statement.all(...this.values) : [];
    const meta =
      rows.length || statement.columns().length
        ? { changes: 0, last_row_id: 0 }
        : (() => {
            const r = statement.run(...this.values);
            return { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) };
          })();
    return { success: true, results: rows, meta: { ...meta, duration: 0 } };
  }
  async first<T>(column?: string): Promise<T | null> {
    const row = this.db.sqlite.prepare(this.sql).get(...this.values);
    return row ? ((column ? row[column] : row) as T) : null;
  }
  async all<T>() {
    return this.execute() as unknown as D1Result<T>;
  }
  async run<T>() {
    return this.all<T>();
  }
}

/** Only flat, server-generated upload names are accepted. Metadata is atomic. */
export class FileBucket {
  constructor(private directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  private file(key: string) {
    if (!/^[a-zA-Z0-9_-]+\.(png|jpg|gif|webp)$/.test(key) && formUploadName(key) === undefined)
      throw new Error('Invalid upload key');
    return resolve(this.directory, key);
  }
  async put(
    key: string,
    body: ReadableStream,
    options?: { httpMetadata?: { contentType?: string } },
  ) {
    const data = new Uint8Array(await new Response(body).arrayBuffer());
    const destination = this.file(key),
      temporary = join(this.directory, `.upload-${randomUUID()}.tmp`);
    await writeFile(
      temporary,
      JSON.stringify({
        contentType: options?.httpMetadata?.contentType,
        data: Buffer.from(data).toString('base64'),
      }),
      { mode: 0o600 },
    );
    await rename(temporary, destination);
  }
  async get(key: string) {
    let file: string;
    try {
      file = this.file(key);
    } catch {
      return null;
    }
    try {
      const stored = JSON.parse(await readFile(file, 'utf8'));
      const body = Buffer.from(stored.data, 'base64');
      return {
        body,
        size: body.length,
        httpMetadata: { contentType: stored.contentType },
        httpEtag: `"${createHash('sha256').update(body).digest('hex')}"`,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  async delete(key: string | string[]) {
    for (const item of Array.isArray(key) ? key : [key]) {
      try {
        await unlink(this.file(item));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  binding(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}
