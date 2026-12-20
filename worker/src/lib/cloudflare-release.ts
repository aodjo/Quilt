import { latestRelease, newer, type ServerUpdates, type UpdateStatus } from './server-update';
import { version as current } from '../../../client/package.json';

const repository = 'aodjo/Quilt';
const key = 'cloudflareRelease';
const maxSize = 24 * 1024 * 1024;
const base = { host: 'workers', direct: true, current } as const;
type Job = { target: string; digest: string; state: 'queued' | 'running' | 'failed' };
type Row = { value_json: string; updated_at: number };
type Asset = { hash: string; type: string; offset: number; length: number; size: number };
type Index = {
  version: string; format: number; moduleSize: number; date: string; flags: string[];
  assets: Record<string, Asset>; migrations: { name: string; statements: string[] }[];
};

function read(db: D1Database) {
  return db.prepare('SELECT value_json, updated_at FROM app_config WHERE config_key=?').bind(key).first<Row>();
}

async function save(db: D1Database, row: Row | null, job: Job) {
  const result = await db.prepare(`INSERT INTO app_config(config_key,value_json,updated_at) VALUES(?,?,?)
    ON CONFLICT(config_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at
    WHERE app_config.updated_at=? AND app_config.value_json=?`)
    .bind(key, JSON.stringify(job), Date.now(), row?.updated_at ?? -1, row?.value_json ?? '').run();
  return result.meta.changes > 0;
}

function pending(job: Job, row: Row) {
  return job.state !== 'failed' && row.updated_at > Date.now() - 10 * 60_000;
}

async function candidate(background = false) {
  const release = await latestRelease(repository, undefined, background);
  const asset = release?.workerAsset;
  if (!release || !asset || !Number.isSafeInteger(asset.id) || asset.id < 1 ||
      !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > maxSize ||
      !/^sha256:[0-9a-f]{64}$/.test(asset.digest)) return null;
  return { version: release.version, url: release.url, asset };
}

// Only an authenticated administrator can queue an update. Never persist a URL,
// a token or executable bytes in D1. Pin both the version and release digest.
export function directUpdates(db: D1Database): ServerUpdates {
  async function status(requested?: string, background = false): Promise<UpdateStatus> {
    try {
      const row = await read(db);
      const job: Job | null = row && JSON.parse(row.value_json);
      if (row && job && newer(job.target, current) && pending(job, row))
        return { ...base, target: job.target, phase: 'deploying' };
      const release = await candidate(background);
      if (!release) return { ...base, phase: 'unpublished' };
      if (!newer(release.version, current)) return { ...base, phase: 'current' };
      const details = { ...base, target: release.version, url: release.url };
      if (requested !== release.version)
        return { ...details, phase: job?.target === release.version ? 'failed' : 'available' };
      const queued = await save(db, row, { state: 'queued', target: release.version, digest: release.asset.digest });
      return queued ? { ...details, phase: 'deploying' } : status();
    } catch {
      return { ...base, phase: 'unreachable' };
    }
  }
  return { check: background => status(undefined, background), start: version => status(version) };
}

async function download(release: NonNullable<Awaited<ReturnType<typeof candidate>>>) {
  const { asset, version } = release;
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/assets/${asset.id}`, {
    headers: { 'User-Agent': 'Quilt-Server-Update', Accept: 'application/octet-stream' },
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok || !response.body) throw new Error('Download failed');
  const bytes = new Uint8Array(asset.size);
  const reader = response.body.getReader();
  let offset = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes.set(value, offset);
    offset += value.length;
  }
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (offset !== bytes.length || 'sha256:' + Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') !== asset.digest)
    throw new Error('Invalid release digest');
  const end = bytes.indexOf(10);
  if (end <= 0 || end >= 1024 * 1024) throw new Error('Invalid release index');
  const index: Index = JSON.parse(new TextDecoder().decode(bytes.subarray(0, end)));
  const data = bytes.subarray(end + 1);
  if (index.format !== 1 || index.version !== version || !Number.isSafeInteger(index.moduleSize) ||
      index.moduleSize < 1 || index.moduleSize > data.length || !index.assets['/index.html'] ||
      !index.assets['/version.json']) throw new Error('Invalid Worker package');
  return { index, data };
}

async function migrate(db: D1Database, index: Index) {
  const applied = await db.prepare('SELECT name FROM d1_migrations ORDER BY id').all<{ name: string }>();
  if (!applied.results.length || applied.results.some((r, i) => r.name !== index.migrations[i]?.name))
    throw new Error('Unexpected migration history');
  for (const { name, statements } of index.migrations.slice(applied.results.length)) {
    await db.batch([
      ...statements.map(sql => db.prepare(sql)),
      db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').bind(name),
    ]);
  }
}

async function deploy(db: D1Database, secret: string, bundle: Awaited<ReturnType<typeof download>>) {
  const { account, name, token } = JSON.parse(secret);
  if (typeof account !== 'string' || !/^[a-f0-9]{32}$/.test(account) ||
      typeof name !== 'string' || !/^[a-z0-9-]+$/.test(name) || typeof token !== 'string' || !token)
    throw new Error('Invalid deployment settings');
  const { index, data } = bundle;
  const script = '/scripts/' + name;
  async function send(path: string, body: string | FormData, auth: string, method = 'POST') {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/workers${path}`, {
      method, body, redirect: 'manual', signal: AbortSignal.timeout(90_000),
      headers: { Authorization: 'Bearer ' + auth, ...(typeof body === 'string' && { 'Content-Type': 'application/json' }) },
    });
    if (!response.ok) throw new Error('Workers API failed ' + response.status);
    const result = await response.json() as { success: boolean; result: { jwt?: string; buckets?: string[][] } };
    if (!result.success) throw new Error('Cloudflare rejected deployment');
    return result.result;
  }
  const files = new Map<string, Asset>();
  const manifest = Object.fromEntries(Object.entries(index.assets).map(([path, file]) => {
    if (!path.startsWith('/') || !/^[0-9a-f]{32}$/.test(file.hash) || file.offset < index.moduleSize ||
        file.length !== Math.ceil(file.size / 3) * 4 || file.offset + file.length > data.length)
      throw new Error('Invalid static asset');
    files.set(file.hash, file);
    return [path, { hash: file.hash, size: file.size }];
  }));
  const session = await send(script + '/assets-upload-session', JSON.stringify({ manifest }), token);
  if (!session.jwt || !session.buckets) throw new Error('Missing upload session');
  let completion = session.buckets.length === 0 ? session.jwt : undefined;
  for (const bucket of session.buckets) {
    const form = new FormData();
    for (const hash of bucket) {
      const file = files.get(hash);
      if (!file) throw new Error('Unknown asset');
      form.set(hash, new Blob([data.subarray(file.offset, file.offset + file.length)], { type: file.type }), hash);
    }
    const upload = await send('/assets/upload?base64=true', form, session.jwt);
    if (upload.jwt) completion = upload.jwt;
  }
  if (!completion) throw new Error('Asset upload incomplete');
  const form = new FormData();
  form.set('metadata', JSON.stringify({
    main_module: 'entry.js', compatibility_date: index.date, compatibility_flags: index.flags,
    bindings: [{ name: 'ASSETS', type: 'assets' }],
    keep_bindings: ['secret_text', 'plain_text', 'json', 'd1', 'durable_object_namespace', 'r2_bucket'],
    assets: { jwt: completion, config: { not_found_handling: 'single-page-application', run_worker_first: ['/api/*', '/uploads/*'] } },
    observability: { enabled: true }, annotations: { 'workers/message': 'Quilt v' + index.version },
  }));
  form.set('entry.js', new Blob([data.subarray(0, index.moduleSize)], { type: 'application/javascript+module' }), 'entry.js');
  await migrate(db, index);
  await send(script + '?excludeScript=true&bindings_inherit=strict', form, token, 'PUT');
}

// Use the existing minute cron. Closing the browser cannot interrupt an upload.
export async function runDirectUpdate(db: D1Database, secret: string) {
  const row = await read(db);
  if (!row) return;
  const job: Job = JSON.parse(row.value_json);
  if (job.state !== 'queued' || !pending(job, row) || !newer(job.target, current)) return;
  if (!await save(db, row, { ...job, state: 'running' })) return;
  try {
    const release = await candidate();
    if (!release || release.version !== job.target || release.asset.digest !== job.digest)
      throw new Error('Release changed');
    await deploy(db, secret, await download(release));
  } catch (error) {
    console.error('Quilt Worker update failed', error instanceof Error ? error.message : 'Unknown failure');
    const running = await read(db);
    if (running && running.value_json === JSON.stringify({ ...job, state: 'running' }))
      await save(db, running, { ...job, state: 'failed' });
  }
}
