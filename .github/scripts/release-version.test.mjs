import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releaseVersion } from './release-version.mjs';

test('increment once per main revision and ignore unrelated and preview tags', () => {
  const tags = ['v1.9.9', 'v1.10.1', 'v1.10.10', 'v2.0.0-beta', 'dev'];
  assert.equal(releaseVersion('1.10.10', tags, []), '1.10.11');
  assert.equal(releaseVersion('1.10.10', tags, ['v1.10.10']), '1.10.10');
  assert.equal(releaseVersion('1.0.0', tags, []), '1.10.11');
  assert.equal(releaseVersion('1.11.0', tags, []), '1.11.0');
  assert.equal(releaseVersion('1.0.1', ['v1.0.0'], []), '1.0.1');
  assert.equal(releaseVersion('1.0.0', [], []), '1.0.0');
  assert.throws(() => releaseVersion('1.1.0-beta', [], []));
});
