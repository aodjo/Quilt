import { github, latestRelease, newer, type ServerUpdates, type UpdateStatus } from './server-update';
import type { Bindings } from '../types';
import { version as current } from '../../../client/package.json';

const key = 'serverUpdateRun';
const deadline = 90 * 60_000;
const base = { host: 'workers', current } as const;
interface Run { target: string; id?: number; failed?: boolean }

/** The deployment workflow owns Cloudflare access. Only dispatch the fixed
 * workflow at a published tag; never accept a repository or ref from a POST. */
export function workerUpdates(env: Bindings): ServerUpdates {
  const { DB: db, QUILT_UPDATE_TOKEN: token, QUILT_UPDATE_REPOSITORY: repo } = env;
  // Existing installations publish their own tags. Official releases are
  // opt-in and use the operator's workflow and configuration on main.
  const official = env.QUILT_UPDATE_SOURCE === 'aodjo/Quilt';
  async function status(requested?: string, background = false): Promise<UpdateStatus> {
    if (!repo || !token) return { ...base, phase: 'disabled' };
    const now = Date.now();
    try {
      const saved = await db.prepare('SELECT value_json,updated_at FROM app_config WHERE config_key=?')
        .bind(key).first<{ value_json: string; updated_at: number }>();
      if (saved) {
        const { id, target, failed } = JSON.parse(saved.value_json) as Run;
        if (newer(target, current) && !failed && saved.updated_at > now - deadline) {
          const job = { ...base, target, phase: 'deploying' } as const;
          if (!id) return job;
          const response = await github(repo, 'actions/runs/' + id, token);
          if (!response.ok) return { ...job, phase: 'unreachable' };
          const run = await response.json() as { status: string; conclusion: string };
          const url = `https://github.com/${repo}/actions/runs/${id}`;
          if (run.status !== 'completed' || run.conclusion === 'success') return { ...job, url };
          if (!requested) return { ...job, url, phase: 'failed' };
        } else if (!requested && newer(target, current)) return { ...base, phase: 'failed', target };
      }
      const release = official ? await latestRelease('aodjo/Quilt', undefined, background) : await latestRelease(repo, token);
      if (!release) return { ...base, phase: 'unpublished' };
      const target = release.version;
      if (!newer(target, current)) return { ...base, phase: 'current' };
      const details = { ...base, target, url: release.url };
      if (requested !== target) return { ...details, phase: 'available' };

      const lock = await db.prepare(`INSERT INTO app_config(config_key,value_json,updated_at) VALUES(?,?,?)
        ON CONFLICT(config_key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
        WHERE app_config.updated_at=? AND app_config.value_json=?`)
        .bind(key, JSON.stringify({ target }), now, saved?.updated_at ?? -1, saved?.value_json ?? '').run();
      if (!lock.meta.changes) return { ...base, target, phase: 'deploying' };
      const record = async (run: Run) => {
        await db.prepare('UPDATE app_config SET value_json=? WHERE config_key=? AND updated_at=?')
          .bind(JSON.stringify(run), key, now).run();
      };
      const dispatch = official
        ? { ref: 'main', inputs: { quilt_release: 'v' + target } }
        : { ref: 'v' + target };
      const response = await github(repo, 'actions/workflows/deploy.yml/dispatches', token, dispatch);
      if (!response.ok) {
        await record({ target, failed: true });
        return { ...base, target, phase: 'failed' };
      }
      if (response.status !== 204) {
        const result = await response.json() as { workflow_run_id: number };
        if (Number.isSafeInteger(result.workflow_run_id)) await record({ target, id: result.workflow_run_id });
      }
      return { ...base, target, phase: 'deploying' };
    } catch {
      return { ...base, phase: 'unreachable' };
    }
  }
  return { check: background => status(undefined, background), start: version => status(version) };
}
