import assert from 'node:assert/strict';
import { test } from 'node:test';
import { databaseButtonSteps, databaseButtonVariableError } from '../../worker/src/lib/database-button';
import type { DbButtonEditPages, DbButtonSettings } from '../../worker/src/lib/database-types';
import { prepareButtonStepCopy, removeButtonStep } from '../src/lib/databaseButtonDraft';

const copyName = (name: string, number: number) => `${name} copy${number === 1 ? '' : ` ${number}`}`;

test('copies a confirmation independently and preserves references when removing the creation it uses', () => {
  const settings: DbButtonSettings = {
    create: { databaseId: null },
    confirm: { message: [{ type: 'text', text: 'Ready?' }], accept: 'Continue', cancel: 'Wait' },
    open: { kind: 'created', mode: 'center' },
    order: ['create', 'confirm', 'open'],
  };
  const copy = prepareButtonStepCopy(settings, 'confirm', copyName)?.();
  assert.ok(copy?.patch.confirmations?.[0]);
  const original = settings.confirm!;
  const duplicate = copy.patch.confirmations[0];
  assert.deepEqual({ message: duplicate.message, accept: duplicate.accept, cancel: duplicate.cancel }, original);
  assert.notStrictEqual(duplicate.message, original.message);
  const removed = removeButtonStep(settings, 'create');
  assert.deepEqual(databaseButtonSteps(removed), ['confirm', 'open']);
  assert.deepEqual(removed.open, settings.open);
  assert.equal(databaseButtonVariableError(removed), 'Add the page before opening it.');
});

test('removes an indexed action without rearranging the other steps', () => {
  const edit = (databaseId: string): DbButtonEditPages => ({
    databaseId, selection: { kind: 'all' }, edits: [{ propertyId: 'title', propertyType: 'title', value: databaseId }],
  });
  const settings: DbButtonSettings = {
    editPages: ['alpha', 'beta', 'gamma'].map(edit),
    variables: [[{ id: 'var-a', name: 'A', formula: '1' }], [{ id: 'var-b', name: 'B', formula: '2' }]],
    order: ['editPages:2', 'variables:1', 'editPages:1', 'variables:0', 'editPages:0'],
  };
  const firstRemoval = removeButtonStep(settings, 'editPages:1');
  assert.deepEqual(firstRemoval.editPages?.map(({ databaseId }) => databaseId), ['alpha', 'gamma']);
  assert.deepEqual(databaseButtonSteps(firstRemoval), ['editPages:1', 'variables:1', 'variables:0', 'editPages:0']);
  const secondRemoval = removeButtonStep(firstRemoval, 'variables:0');
  assert.deepEqual(secondRemoval.variables, [settings.variables![1]]);
  assert.deepEqual(databaseButtonSteps(secondRemoval), ['editPages:1', 'variables:0', 'editPages:0']);
});

test('allocates fresh variable identifiers and names for a copy without changing existing references', () => {
  const settings: DbButtonSettings = {
    variables: [
      [{ id: 'cost', name: 'Cost', formula: '12' }],
      [{ id: 'prepared', name: 'Cost copy', formula: 'variable("Cost") * 2' }],
    ],
    notify: { recipients: { kind: 'people', userIds: [], includeActor: true }, message: [{ type: 'variable', variableId: 'cost' }] },
  };
  const copy = prepareButtonStepCopy(settings, 'variables:0', copyName)?.();
  assert.ok(copy?.patch.variables);
  const variable = copy.patch.variables[2][0];
  assert.equal(variable.name, 'Cost copy 2');
  assert.notEqual(variable.id, 'cost');
  assert.equal(variable.formula, '12');
  assert.equal(databaseButtonVariableError({ ...settings, ...copy.patch,
    order: ['variables:0', copy.step, 'variables:1', 'notify'] }), null);
  assert.equal(prepareButtonStepCopy(settings, 'notify', copyName), undefined);
  assert.equal(prepareButtonStepCopy({ open: { kind: 'url', url: 'https://example.test/' } }, 'open', copyName), undefined);
});
