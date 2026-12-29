import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeStageProgress, normalizePlan } from '../src/project-progress.mjs';

test('own status boxes override marks, then semantic state; missing IDs in either source survive', () => {
  const boxes = Object.assign(Object.create({ inherited: 'x', ghost: 'x' }), {
    one: ' ', two: 'X', three: '~', four: '?', extra: 'x',
  });
  const plan = normalizePlan({ status: { boxes }, tasks: [
    { id: 'one', mark: 'x', state: 'done' },
    { id: 'two', mark: '~' },
    { id: 'three', state: 'done' },
    { id: 'four', mark: 'X', state: 'stopped' },
    { id: 'inherited', state: 'doing' },
    { taskId: 'five', state: 'done' },
    { id: 'six', state: 'dropped' },
    { id: 'seven', state: 'stopped' },
    { id: 'eight', state: 'todo' },
    { id: 'nine', mark: ' ', state: 'done' },
  ] }, 0);
  assert.deepEqual(Object.fromEntries(plan.tasks.map(t => [t.id, t.mark])), {
    one: ' ', two: 'x', three: '~', four: 'x', inherited: ' ', five: 'x',
    six: '~', seven: '~', eight: ' ', nine: ' ', extra: 'x',
  });
});

test('disagreeing states and explicit conflicts cannot silently become confirmed tasks', () => {
  const result = computeStageProgress([{ tasks: [
    { id: '1', state: 'done' }, { id: '1', state: 'doing' },
    { id: '2', state: 'todo', conflict: true }, { id: '3', state: 'stopped' },
  ], status: { boxes: { 2: 'X', 4: 'x' } } }]);
  assert.deepEqual([result.display, result.conflicts, result.unconfirmed, result.excluded], ['1/3', 2, 2, 1]);
});

test('a status-only plan with uppercase boxes remains distinct from missing coverage', () => {
  const result = computeStageProgress([{ status: { boxes: { 1: 'X', 2: ' ', 3: '~' } } }]);
  assert.equal(result.display, '1/2');
  assert.equal(computeStageProgress([{ status: {} }]).display, '미집계');
});
