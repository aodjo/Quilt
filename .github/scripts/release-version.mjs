import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const stable = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;

function compare(a, b) {
  const [x, y, z] = a.split('.').map(Number);
  const [i, j, k] = b.split('.').map(Number);
  return x - i || y - j || z - k;
}

// A manually chosen higher minor/major takes precedence. Rerunning the
// workflow on an already tagged commit must never mint another release.
export function releaseVersion(current, tags, pointsAtHead) {
  if (!stable.test(current)) throw new Error('Expected a stable client version');
  const latest = tags.filter(t => t.startsWith('v') && stable.test(t.slice(1)))
    .map(t => t.slice(1)).sort(compare).at(-1);
  if (!latest || compare(current, latest) > 0) return current;
  if (current === latest && pointsAtHead.includes('v' + current)) return current;
  const [major, minor, patch] = latest.split('.');
  const next = [major, minor, Number(patch) + 1].join('.');
  if (!stable.test(next)) throw new Error('Set a higher minor version');
  return next;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tags = (...args) => execFileSync('git', ['tag', ...args], { encoding: 'utf8' }).trim().split('\n');
  const { version } = JSON.parse(readFileSync('client/package.json', 'utf8'));
  console.log(releaseVersion(version, tags(), tags('--points-at', 'HEAD')));
}
