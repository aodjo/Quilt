import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { SqliteDatabase } from '../src/storage';
import type { Bindings } from '../../worker/src/types';
import { workerUpdates } from '../../worker/src/lib/worker-update';
import { newer } from '../../worker/src/lib/server-update';

test('only stable, strictly newer releases qualify', () => {
  assert.equal(newer('1.10.0', '1.9.1'), true);
  for (const version of ['v2.0.0', '2.0.0-beta', 'main', '2.0.0/path', '1.0.0', '0.9.9'])
    assert.equal(newer(version, '1.0.0'), false);
});

test('Worker deployment pins the published tag and shares one run across admin requests', async t => {
  const db = new SqliteDatabase(':memory:', resolve('../worker/migrations'));
  t.after(() => db.close());
  const env = { DB: db.binding(), QUILT_UPDATE_REPOSITORY: 'test/quilt' } as Bindings;
  assert.equal((await workerUpdates(env).check()).phase, 'disabled');
  const updates = workerUpdates({ ...env, QUILT_UPDATE_TOKEN: 'test-only' });
  const target = '900.0.0';
  let starts = 0, failed = false;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal((options.headers as Record<string, string>).Authorization, 'Bearer test-only');
    assert.equal(options.redirect, 'manual');
    if (url === 'https://api.github.com/repos/test/quilt/releases/latest')
      return Response.json({ tag_name: 'v' + target, assets: [] });
    if (url === 'https://api.github.com/repos/test/quilt/actions/runs/456')
      return Response.json(failed ? { status: 'completed', conclusion: 'failure' } : { status: 'in_progress' });
    assert.equal(url, 'https://api.github.com/repos/test/quilt/actions/workflows/deploy.yml/dispatches');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(String(options.body)), { ref: 'v' + target });
    starts++;
    return Response.json({ workflow_run_id: 456 });
  });
  assert.equal((await updates.start('123.0.0')).phase, 'available');
  assert.equal(starts, 0);
  const results = await Promise.all([updates.start(target), updates.start(target)]);
  assert.ok(results.every(r => r.phase === 'deploying'));
  assert.equal(starts, 1);
  const job = await updates.check();
  assert.equal(job.url, 'https://github.com/test/quilt/actions/runs/456');
  assert.equal(JSON.stringify(job).includes('test-only'), false);
  assert.equal((await updates.start(target)).phase, 'deploying');
  assert.equal(starts, 1);
  failed = true;
  assert.equal((await updates.check()).phase, 'failed');
  assert.equal((await updates.start(target)).phase, 'deploying');
  assert.equal(starts, 2);
});

test('official Worker updates use the public release and the operator deployment workflow', async t => {
  const db = new SqliteDatabase(':memory:', resolve('../worker/migrations'));
  t.after(() => db.close());
  const updates = workerUpdates({
    DB: db.binding(), QUILT_UPDATE_REPOSITORY: 'operator/private', QUILT_UPDATE_SOURCE: 'aodjo/Quilt',
    QUILT_UPDATE_TOKEN: 'test-only',
  } as Bindings);
  let starts = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const headers = new Headers(options.headers);
    if (url === 'https://api.github.com/repos/aodjo/Quilt/releases/latest') {
      assert.equal(headers.has('authorization'), false);
      return Response.json({ tag_name: 'v900.0.0', assets: [] });
    }
    assert.equal(url, 'https://api.github.com/repos/operator/private/actions/workflows/deploy.yml/dispatches');
    assert.equal(headers.get('authorization'), 'Bearer test-only');
    assert.deepEqual(JSON.parse(String(options.body)), { ref: 'main', inputs: { quilt_release: 'v900.0.0' } });
    starts++;
    return new Response(null, { status: 204 });
  });
  assert.equal((await updates.check()).url, 'https://github.com/aodjo/Quilt/releases/tag/v900.0.0');
  assert.equal((await updates.start('890.0.0')).phase, 'available');
  assert.equal(starts, 0);
  assert.equal((await updates.start('900.0.0')).phase, 'deploying');
  assert.equal((await updates.check()).phase, 'deploying');
  assert.equal(starts, 1);
});
