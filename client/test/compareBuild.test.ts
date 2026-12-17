import assert from 'node:assert/strict';
import test from 'node:test';
import { compareBuild } from '../src/lib/compareBuild';

const assets = ['assets/main.js', 'assets/main.css'];
const loaded = new Set(assets.map(file => '/' + file));
const check = (version: string, files = assets) =>
  compareBuild({ version, assets: files }, '1.9.0', loaded);

test('compares version components numerically and ignores older deployments', () => {
  assert.equal(check('1.10.0')?.version, '1.10.0');
  assert.equal(check('1.8.10', ['assets/old.js']), null);
  assert.equal(check('1.9.0'), null);
});

test('identifies distinct script and stylesheet builds at the same version', () => {
  const script = check('1.9.0', ['assets/new.js', assets[1]]);
  const style = check('1.9.0', [assets[0], 'assets/new.css']);
  assert.ok(script && style);
  assert.notEqual(script.id, style.id);
});

test('invalid responses cannot be mistaken for updates', () => {
  for (const data of [null, {}, { version: '1.10.0', assets: [] }, { version: 'invalid', assets }])
    assert.throws(() => compareBuild(data, '1.9.0', loaded));
});
