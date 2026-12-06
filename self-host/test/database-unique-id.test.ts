import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDatabaseMutation, normalizeDatabase } from '../../worker/src/lib/database';
import { databaseRowValue } from '../../worker/src/lib/database-chart';
import { evaluateDatabase } from '../../worker/src/lib/database-formula';
import { suggestDatabaseIdPrefix } from '../../worker/src/lib/database-unique-id';

test('ID prefix suggestions use title initials or an abbreviated single word', () => {
  assert.equal(suggestDatabaseIdPrefix('Quilt Project Deliveries'), 'QPD');
  assert.equal(suggestDatabaseIdPrefix('Projects'), 'PRO');
  assert.equal(suggestDatabaseIdPrefix('AlphaBeta'), 'AB');
  assert.equal(suggestDatabaseIdPrefix('Quilt-Project 2026'), 'QP2');
  assert.equal(suggestDatabaseIdPrefix('한글 작업 목록'), 'TSK');
  assert.equal(suggestDatabaseIdPrefix(''), 'TSK');
  assert.equal(suggestDatabaseIdPrefix('A'), 'TSK');
});

test('database IDs stay with rows, never reuse deleted numbers, and expose the edited prefix', () => {
  const before = normalizeDatabase({
    title: 'Tasks', schema: { properties: [{ id: 'title', name: 'Title', type: 'title' }] },
    rows: [
      { id: 'later', cells: { title: 'Later' }, createdAt: '2026-12-06T12:00:00Z' },
      { id: 'earlier', cells: { title: 'Earlier' }, createdAt: '2026-12-06T11:00:00Z' },
    ],
  });
  const property = { id: 'task-id', name: 'Task ID', type: 'unique_id' as const };
  const added = applyDatabaseMutation(before, { type: 'property.add', property });
  assert.deepEqual(added.rows.map(({ uniqueNumber }) => uniqueNumber), [2, 1]);
  assert.equal(added.uniqueIdCounter, 2);
  assert.throws(() => applyDatabaseMutation(added, { type: 'property.add', property: { ...property, id: 'second' } }), /only one ID/);
  assert.throws(() => applyDatabaseMutation(added, { type: 'row.update', id: 'earlier', cells: { 'task-id': 500 } }), /read-only/);

  const reordered = applyDatabaseMutation(added, { type: 'row.move', id: 'earlier', beforeId: 'later' });
  const removed = applyDatabaseMutation(reordered, { type: 'row.delete', id: 'later' });
  const creation = { type: 'row.add' as const, row: { id: 'next', cells: {}, uniqueNumber: 999,
    createdAt: '2026-12-06T13:00:00Z', updatedAt: '2026-12-06T13:00:00Z' } };
  const created = applyDatabaseMutation(removed, creation);
  assert.deepEqual(created.rows.map(({ uniqueNumber }) => uniqueNumber), [1, 3]);
  assert.deepEqual(applyDatabaseMutation(created, creation), created);
  const duplicated = applyDatabaseMutation(created, { type: 'row.duplicate', id: 'earlier', newId: 'copy' });
  assert.equal(duplicated.rows.find(({ id }) => id === 'copy')?.uniqueNumber, 4);
  const rewritten = normalizeDatabase({ ...duplicated, uniqueIdCounter: 9999,
    rows: duplicated.rows.map((row) => ({ ...row, uniqueNumber: 900 })) }, duplicated);
  assert.equal(rewritten.uniqueIdCounter, 4);
  assert.deepEqual(rewritten.rows.map(({ uniqueNumber }) => uniqueNumber), [1, 4, 3]);

  const updated = applyDatabaseMutation(rewritten, {
    type: 'property.update', id: property.id, patch: { uniqueIdPrefix: 'qa' },
  });
  assert.equal(updated.schema.properties[1].uniqueIdPrefix, 'QA');
  assert.equal(databaseRowValue(updated, updated.rows[2], updated.schema.properties[1]), 'QA-3');
  assert.equal(evaluateDatabase(updated, {}).computed.next?.[property.id], 'QA-3');
  assert.deepEqual(normalizeDatabase(JSON.parse(JSON.stringify(updated))), updated);
});
