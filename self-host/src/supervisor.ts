import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { newer, versionPattern } from '../../worker/src/lib/server-update';
import { atomicJson, download, progressFile, stage, updatesDir } from './server-update';

const data = resolve(process.env.DATA_DIR || './data');
const root = updatesDir(data), progress = progressFile(data);
const activeFile = join(root, 'active.json'), trial = join(root, 'trial.json');
const repo = process.env.QUILT_UPDATE_REPOSITORY ?? 'aodjo/Quilt';
const base = JSON.parse(readFileSync(join(process.env.CLIENT_DIR!, 'version.json'), 'utf8')).version;
mkdirSync(root, { recursive: true, mode: 0o700 });
const read = (path: string) => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
const saved = read(activeFile);
let active = saved && newer(saved.version, base) ? saved : { version: base };
let child: ChildProcess, changing = false, stopping = false;

function rollback() {
  const attempt = read(trial);
  if (!attempt) return;
  if (attempt.directory !== active.directory) {
    // A failed boot can have migrated SQLite. Restore the closed database,
    // including its side files, before the previous build opens it again.
    if (!/^backup-\d+$/.test(attempt.backup)) throw new Error('Invalid backup');
    for (const file of ['quilt.sqlite', 'quilt.sqlite-wal', 'quilt.sqlite-shm', 'quilt.sqlite-journal']) {
      const original = join(root, attempt.backup, file);
      if (existsSync(original)) cpSync(original, join(data, file));
      else rmSync(join(data, file), { force: true });
    }
    atomicJson(progress, { phase: 'failed', target: attempt.version });
  }
  rmSync(trial);
}

function boot(build: { version: string; directory?: string }) {
  if (!versionPattern.test(build.version) || (build.directory && !/^stage-[a-zA-Z0-9]+$/.test(build.directory)))
    throw new Error('Invalid build');
  const path = build.directory && join(root, build.directory);
  const processChild = fork(path ? join(path, 'server.cjs') : resolve('dist/index.mjs'), [], {
    env: {
      ...process.env, QUILT_SERVER_VERSION: build.version, QUILT_UPDATE_REPOSITORY: repo,
      ...(path && { MIGRATIONS_DIR: join(path, 'migrations'), CLIENT_DIR: join(path, 'client') }),
    },
  });
  child = processChild;
  processChild.once('exit', code => {
    if (child === processChild && !changing) process.exit(code ?? 1);
  });
  processChild.on('message', (message: any) => {
    if (message?.type === 'install' && !changing && !stopping && child === processChild)
      void install(message.update);
  });
  return processChild;
}

async function install(request: Parameters<typeof download>[2]) {
  if (!request || !newer(request.version, active.version)) return;
  changing = true;
  const previous = child;
  const status = (phase: string) => atomicJson(progress, { phase, target: request.version });
  try {
    status('downloading');
    const bytes = await download(repo, active.version, request);
    const directory = basename(stage(root, request.version, bytes));
    const next = { version: request.version, directory };
    status('backup');
    const closed = once(previous, 'exit');
    previous.kill('SIGTERM');
    const [code] = await closed;
    if (code !== 0) throw new Error('Shutdown failed');
    const backup = 'backup-' + Date.now();
    mkdirSync(join(root, backup), { mode: 0o700 });
    for (const file of readdirSync(data)) if (file !== basename(root))
      cpSync(join(data, file), join(root, backup, file), { recursive: true, errorOnExist: true, force: false });
    atomicJson(trial, { ...next, backup });
    status('restarting');
    const candidate = boot(next);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => candidate.kill('SIGKILL'), 60000);
      candidate.once('exit', () => { clearTimeout(timeout); reject(new Error('Startup failed')); });
      candidate.once('message', message => {
        if (message === 'ready') { clearTimeout(timeout); resolve(); }
      });
    });
    atomicJson(activeFile, next);
    active = next;
    rmSync(trial);
    rmSync(progress);
  } catch (error) {
    console.error('Quilt update failed', error instanceof Error ? error.message : 'unknown');
    if (child !== previous && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'exit');
      child.kill('SIGTERM');
      await closed;
    }
    rollback();
    status('failed');
    if (previous.exitCode !== null || previous.signalCode !== null) boot(active);
    else previous.send('update-failed');
  } finally {
    changing = false;
  }
}

rollback();
const interrupted = read(progress);
if (interrupted && interrupted.target === active.version) rmSync(progress);
else if (interrupted) atomicJson(progress, { ...interrupted, phase: 'failed' });
boot(active);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    stopping = true;
    changing = false;
    child.kill(signal);
  });
