import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { latestRelease, newer, type ServerUpdates, type UpdateStatus } from '../../worker/src/lib/server-update';

export const updatesDir = (data: string) => join(data, '.quilt-updates');
export const progressFile = (data: string) => join(updatesDir(data), 'progress.json');
export const maxAsset = 32 * 1024 * 1024;
type Release = NonNullable<Awaited<ReturnType<typeof latestRelease>>>;
type Plan = { version: string; digest: string; size: number; id: number };

function plan(release: Release): Plan {
  const a = release.asset;
  if (!a || !Number.isSafeInteger(a.id) || a.id <= 0 || !/^sha256:[a-f0-9]{64}$/.test(a.digest) ||
      !Number.isSafeInteger(a.size) || a.size < 1 || a.size > maxAsset) throw new Error('Missing or malformed update asset');
  return { version: release.version, id: a.id, digest: a.digest, size: a.size };
}

export function dockerUpdates(data: string, current: string, repo: string): ServerUpdates {
  let pending = false;
  const base = { host: 'docker', current } as const;
  async function status(requested?: string, background = false): Promise<UpdateStatus> {
    if (!repo || !process.send) return { ...base, phase: 'disabled' };
    const progress = progressFile(data);
    try {
      const state = existsSync(progress) ? JSON.parse(readFileSync(progress, 'utf8')) : null;
      if (state && state.phase !== 'failed') return { ...base, ...state };
      if (pending) return { ...base, phase: 'downloading' };
      const release = await latestRelease(repo, undefined, background);
      if (!release) return { ...base, phase: 'unpublished' };
      if (!newer(release.version, current)) return { ...base, phase: 'current' };
      const details = { ...base, target: release.version, url: release.url };
      if (!release.asset) return { ...details, phase: 'unpublished' };
      const update = plan(release);
      if (!requested && state?.phase === 'failed' && state.target === update.version)
        return { ...details, phase: 'failed' };
      if (requested !== update.version) return { ...details, phase: 'available' };
      if (!pending) {
        pending = true;
        process.send({ type: 'install', update });
      }
      return { ...details, phase: 'downloading' };
    } catch {
      return { ...base, phase: 'unreachable' };
    }
  }
  process.on('message', message => { if (message === 'update-failed') pending = false; });
  return { check: background => status(undefined, background), start: version => status(version) };
}

// Resolve the repository and asset independently in the supervisor. The
// application cannot instruct the supervisor to download from another origin.
export async function download(repo: string, current: string, requested: Plan) {
  const release = await latestRelease(repo);
  if (!release || !newer(release.version, current)) throw new Error('No newer release');
  const asset = plan(release);
  if (asset.version !== requested.version || asset.id !== requested.id || asset.digest !== requested.digest)
    throw new Error('Release has changed');
  const response = await fetch(`https://api.github.com/repos/${repo}/releases/assets/${asset.id}`, {
    headers: { 'User-Agent': 'Quilt-Server-Update', Accept: 'application/octet-stream' },
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok || !response.body) throw new Error('Download failed');
  const buffer = Buffer.alloc(asset.size);
  let offset = 0;
  const reader = response.body.getReader();
  while (true) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    buffer.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== asset.size || 'sha256:' + createHash('sha256').update(buffer).digest('hex') !== asset.digest)
    throw new Error('Release digest mismatch');
  return buffer;
}

// An explicit file map avoids extraction of archive links, ownership and paths.
export function stage(directory: string, version: string, bytes: Buffer) {
  const bundle = JSON.parse(gunzipSync(bytes, { maxOutputLength: 96 * 1024 * 1024 }).toString());
  if (bundle.format !== 1 || bundle.version !== version || !bundle.files?.['server.cjs'] ||
      !bundle.files['client/index.html'] || !bundle.files['client/version.json'] ||
      !bundle.files['migrations/0001_initial_schema.sql']) throw new Error('Invalid update package');
  const temp = mkdtempSync(join(directory, 'stage-'));
  for (const [file, value] of Object.entries(bundle.files)) {
    if (typeof value !== 'string' || !/^(server\.cjs|client\/[\w./-]+|migrations\/[\w-]+\.sql)$/.test(file) ||
        file.split('/').some(part => !part || part.startsWith('.'))) throw new Error('Invalid update path');
    const destination = join(temp, file);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, Buffer.from(value, 'base64'), { flag: 'wx' });
  }
  const manifest = JSON.parse(readFileSync(join(temp, 'client/version.json'), 'utf8'));
  if (manifest.version !== version) throw new Error('Client version mismatch');
  return temp;
}

export function atomicJson(file: string, value: object) {
  writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600 });
  renameSync(file + '.tmp', file);
}
