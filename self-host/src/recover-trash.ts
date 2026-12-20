import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { restoreExpiredTrash } from '../../worker/src/db/trash';
import { listRecoverableTrash } from '../../worker/src/db/trash-retention';
import { SqliteDatabase } from './storage';

async function run() {
  const [action, id, ...extra] = process.argv.slice(2);
  if (!id || extra.length || (action !== 'list' && action !== 'restore'))
    throw new Error('Usage: recover-trash.mjs list <workspace-id> | restore <trash-id>');

  const path = resolve(process.env.DATA_DIR || './data', 'quilt.sqlite');
  if (!existsSync(path)) throw new Error(`Quilt database does not exist at ${path}`);
  const db = new SqliteDatabase(path, resolve(process.env.MIGRATIONS_DIR || '../worker/migrations'));
  try {
    if (action === 'list') {
      console.log(JSON.stringify(await listRecoverableTrash(db.binding(), id), null, 2));
      return;
    }
    const page = await restoreExpiredTrash(db.binding(), id);
    if (!page) throw new Error('No expired snapshot is available for that trash ID');
    console.log(JSON.stringify({ pageId: page.id, workspaceId: page.workspaceId }));
  } finally {
    db.close();
  }
}

try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
