/** Only a release from the operator's repository may be installed. The browser
 * can echo the displayed version, never supply a URL, branch or command. */
export interface UpdateStatus {
  host: 'docker' | 'workers';
  current: string;
  target?: string;
  phase: 'disabled' | 'unpublished' | 'current' | 'available' | 'downloading' |
    'backup' | 'restarting' | 'deploying' | 'installed' | 'failed' | 'unreachable';
  url?: string;
  direct?: boolean;
}
export interface ServerUpdates {
  check(background?: boolean): Promise<UpdateStatus>;
  start(version: string): Promise<UpdateStatus>;
}

export const versionPattern = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
export function newer(version: string, current: string) {
  if (!versionPattern.test(version) || !versionPattern.test(current)) return false;
  const a = version.split('.').map(Number), b = current.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

export function github(repo: string, path: string, token?: string, body?: object) {
  if (!/^[\w-]+\/[\w-][\w.-]*$/.test(repo)) throw new Error('Invalid update repository');
  return fetch(`https://api.github.com/repos/${repo}/${path}`, {
    method: body ? 'POST' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(12000),
    headers: {
      'User-Agent': 'Quilt-Server-Update', Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });
}

interface Asset { id: number; name: string; digest: string; size: number }
// Share public lookups between administrator tabs. Manual checks and installs
// always fetch the current release, and private responses are never cached.
let recent: { repo: string; until: number; release: Awaited<ReturnType<typeof fetchRelease>> } | undefined;
export async function latestRelease(repo: string, token?: string, background = false) {
  if (token) return fetchRelease(repo, token);
  if (background && recent?.repo === repo && Date.now() < recent.until) return recent.release;
  const release = await fetchRelease(repo);
  recent = { repo, until: Date.now() + 120_000, release };
  return release;
}

async function fetchRelease(repo: string, token?: string) {
  const response = await github(repo, 'releases/latest', token);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Release lookup failed');
  const release = await response.json() as { tag_name: string; prerelease: boolean; draft: boolean; assets: Asset[] };
  const version = release.tag_name?.slice(1);
  if (release.draft || release.prerelease || !release.tag_name?.startsWith('v') || !versionPattern.test(version))
    throw new Error('Invalid release');
  return {
    version, url: `https://github.com/${repo}/releases/tag/v${version}`,
    workerAsset: release.assets.find(asset => asset.name === 'quilt-worker.bin'),
    asset: release.assets.find(asset => asset.name === 'quilt-node24.json.gz'),
  };
}
