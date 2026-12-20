import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function validateSessionSecret(value?: string): string {
  if (!value || value.trim().length < 32)
    throw new Error('SESSION_SECRET must contain at least 32 random characters');
  return value;
}

/** Resolve the key before SQLite creates its file. An existing database may
 * contain OAuth credentials encrypted with a key managed by the operator. */
export function resolveSessionSecret(data: string, configured?: string): string {
  if (configured) return validateSessionSecret(configured);

  const path = join(data, '.session-secret');
  if (!existsSync(path)) {
    if (existsSync(join(data, 'quilt.sqlite'))) {
      throw new Error(
        'Existing Quilt database has no session key. Restore SESSION_SECRET or the original .session-secret file.',
      );
    }
    // Exclusive creation prevents a second process from replacing the key.
    writeFileSync(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600, flush: true });
  }
  const saved = readFileSync(path, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(saved)) {
    throw new Error('Invalid .session-secret file. Restore the original key from backup.');
  }
  return saved;
}
