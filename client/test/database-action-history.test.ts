import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseActionHistory, type DatabaseHistoryAction } from '../src/lib/databaseActionHistory';

function action(id: string, applied: string[], carryTo?: string[]): DatabaseHistoryAction {
  return { id, carryTo, apply: async (direction) => { applied.push(`${direction} ${id}`); } };
}

test('a named move can be undone beneath a later edit, then a new edit clears redo', async () => {
  const history = new DatabaseActionHistory('/table');
  const applied: string[] = [];
  const move = action('move', applied);
  history.record('/table', move);
  history.record('/table', action('later edit', applied));
  assert.equal(await history.run('undo', move), true);
  await history.run('undo');
  await history.run('redo');
  assert.deepEqual(applied, ['undo move', 'undo later edit', 'redo later edit']);
  assert.equal(history.snapshot().canRedo, true);
  history.record('/table', action('new edit', applied));
  assert.equal(await history.run('redo'), false);
});

test('keyboard history waits for a pending cell write before selecting Undo', async () => {
  const history = new DatabaseActionHistory('/table');
  const applied: string[] = [];
  history.record('/table', action('move', applied));
  let commit!: () => void;
  const write = new Promise<void>((resolve) => { commit = resolve; }).then(() => {
    history.record('/table', action('cell', applied));
  });
  history.trackWrite(write);
  const undo = history.run('undo');
  assert.ok(history.writeBarrier());
  assert.deepEqual(applied, []);
  commit();
  assert.equal(await undo, true);
  await history.run('undo');
  await history.run('redo');
  await history.run('redo');
  assert.deepEqual(applied, ['undo cell', 'undo move', 'redo move', 'redo cell']);
});

test('navigation only carries an affected move into its item page and rejects stale edit acknowledgments', async () => {
  const history = new DatabaseActionHistory('/table?row=item');
  const applied: string[] = [];
  history.record('/table?row=item', action('cell', applied));
  history.record('/table?row=item', action('move', applied, ['/document']));
  history.switchPath('/document');
  history.record('/table?row=item', action('late cell', applied));
  await history.run('undo');
  assert.equal(await history.run('undo'), false);
  history.switchPath('/unrelated');
  assert.equal(await history.run('redo'), false);
  assert.deepEqual(applied, ['undo move']);
});
