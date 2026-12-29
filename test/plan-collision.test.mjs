import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './helpers/temp.mjs';
import { openStore } from '../src/store.mjs';
import { createPlanTool } from '../src/plan-tool.mjs';
import { randomUUID } from 'node:crypto';
import { createProject, readProjectPlans, tombstoneProject, writeProjectPlanStatus } from '../src/project-registry.mjs';
import { withBoardLock } from '../src/board-ledger.mjs';
import { applyBoardAnswer } from '../src/decide.mjs';
import { buildViewModel } from '../src/render.mjs';

function fixture(t) {
  const { dir } = tempDir(t, 'plan-collision-');
  const store = openStore(join(dir, 'state'));
  const cwd = join(dir, 'project');
  const planPath = join(cwd, '.omo', 'plans', 'same.md');
  mkdirSync(join(cwd, '.omo', 'plans'), { recursive: true });
  writeFileSync(planPath, '# same\n');
  const question = { id: 'Q1', state: 'open', text: 'pick?', recommend: 'A', reason: 'fast', blocks: false,
    options: { A: { text: 'a', consequence: 'fast' }, B: { text: 'b', consequence: 'slow' } } };
  const input = { planPath, goal: 'goal', stage: 'review', stageNote: '', ideal: [], components: [],
    questions: [question], waves: [], tasks: [], outOfScope: [] };
  let clock = 1700000000000;
  function lead(sessionId, projectId) {
    store.replace(`sessions/${sessionId}/meta.json`, { sessionId, projectId, hostPid: process.pid, running: false });
    return createPlanTool({ store, sessionId, cwd, isEnabled: () => true, publish: () => ({ ok: true }),
      now: () => clock, onError: () => {}, onRecover: () => {} });
  }
  const project = (ownerSessionId, expectedRevision = 0) => createProject(store,
    { ownerSessionId, expectedRevision, requestId: randomUUID(), name: 'Same', cwd }).projectId;
  return { store, input, lead, project, expire: () => { clock += 61_000; } };
}

test('an idle live legacy host keeps its question when another session drops it', async (t) => {
  const { store, input, lead } = fixture(t);
  await lead('first').execute(input);
  await assert.rejects(lead('second').execute({ ...input, questions: [] }), { code: 'LIVE_OWNER' });
  assert.deepEqual(store.readSnapshot().closures, []);
});

test('the active owner controls the first question, even after publishing an empty plan', async t => {
  const { store, input, lead, project } = fixture(t);
  const id = project('a');
  const a = lead('a', id);
  const b = lead('b', id);
  await a.execute({ ...input, questions: [] });
  await assert.rejects(b.execute(input), { status: 409, code: 'LIVE_OWNER' });
  assert.deepEqual(store.readSnapshot().decisions, []);
  assert.equal(readProjectPlans(store, id).length, 1);
  const result = await a.execute(input);
  assert.deepEqual(result.details.created, [1]);
  assert.equal(store.readSnapshot().decisions[0].sessionId, 'a');
});

test('the new owner of a question-free plan retains control across source changes and the old host restarting', async t => {
  const { store, input, lead, project } = fixture(t);
  const id = project('a');
  const empty = { ...input, questions: [] };
  const a = lead('a', id);
  const b = lead('b', id);
  await assert.rejects(b.execute(empty), { code: 'LIVE_OWNER' });
  await a.execute(empty);
  const [prior] = readProjectPlans(store, id);
  store.replace('sessions/a/meta.json', { sessionId: 'a', projectId: id, hostPid: 2147480000 });
  await b.execute(empty);
  assert.throws(() => writeProjectPlanStatus(store, prior.planInstanceId, prior.status), { code: 'STALE' });
  const restarted = lead('a', id);
  writeFileSync(input.planPath, '# changed\n');
  await assert.rejects(restarted.execute(empty), { code: 'LIVE_OWNER' });
  assert.equal(readProjectPlans(store, id).length, 2);
  assert.deepEqual((await b.execute(input)).details.created, [1]);
});

test('legacy empty revisions cannot transfer control away from a live host', async t => {
  const { store, input, lead } = fixture(t);
  const a = lead('a');
  const b = lead('b');
  await a.execute({ ...input, questions: [] });
  await assert.rejects(b.execute({ ...input, questions: [] }), { code: 'LIVE_OWNER' });
  await assert.rejects(b.execute(input), { code: 'LIVE_OWNER' });
  assert.equal(store.readPlans()[0].rev.rev, 1);
});

test('two projects in the same folder keep independent plan revisions, statuses and decisions', async t => {
  const { store, input, lead, project } = fixture(t);
  const a = project('a');
  const b = project('b', 1);
  const first = lead('a', a);
  const initial = await first.execute(input);
  const other = await lead('b', b).execute({ ...input, goal: 'other' });
  const again = await first.execute({ ...input, goal: 'updated' });
  assert.notEqual(a, b);
  assert.notEqual(initial.details.planInstanceId, other.details.planInstanceId);
  assert.equal(again.details.planInstanceId, initial.details.planInstanceId);
  assert.deepEqual(again.details.opened, initial.details.created);
  assert.equal(readProjectPlans(store, a)[0].rev.rev, 2);
  assert.equal(readProjectPlans(store, b)[0].rev.plan.goal, 'other');
  assert.equal(readProjectPlans(store, b)[0].status.bySessionId, 'b');
  const snapshot = store.readSnapshot();
  assert.deepEqual(snapshot.decisions.map(d => d.projectId), [a, b]);
  assert.deepEqual(snapshot.closures, []);
  assert.deepEqual(snapshot.plans, []);
});

test('live project ownership blocks replacement before saving; dead host allows same-project takeover', async t => {
  const { store, input, lead, project } = fixture(t);
  const projectId = project('a');
  const first = await lead('a', projectId).execute(input);
  const next = lead('b', projectId);
  await assert.rejects(next.execute(input), { status: 409, code: 'LIVE_OWNER' });
  assert.equal(readProjectPlans(store, projectId).length, 1);
  assert.deepEqual(store.readSnapshot().closures, []);
  store.replace('sessions/a/meta.json', { projectId, sessionId: 'a', hostPid: 2147480000 });
  const takeover = await next.execute(input);
  assert.deepEqual(takeover.details.closed, first.details.created);
  assert.equal(takeover.details.created.length, 1);
  assert.notEqual(first.details.planInstanceId, takeover.details.planInstanceId);
  assert.equal(store.readSnapshot().decisions.at(-1).sessionId, 'b');
});

test('settlement refreshes only the active instance after a source change, without duplicating its open question', async t => {
  const { store, input, lead, project, expire } = fixture(t);
  const projectId = project('a');
  const tool = lead('a', projectId);
  const original = await tool.execute(input);
  writeFileSync(input.planPath, '- [ ] 1. New task\n');
  const changed = await tool.execute(input);
  writeFileSync(input.planPath, '- [x] 1. New task\n');
  expire();
  await tool.onSettled();
  const plans = readProjectPlans(store, projectId);
  assert.equal(plans.length, 2);
  assert.deepEqual(changed.details.opened, original.details.created);
  assert.deepEqual(plans.find(p => p.planInstanceId === original.details.planInstanceId).status.boxes, {});
  assert.equal(plans.find(p => p.planInstanceId === changed.details.planInstanceId).status.boxes['1'], 'x');
  assert.deepEqual(store.readPlans(), []);
});

test('an explicit decision from a different question cannot redirect or close the original', async t => {
  const { store, input, lead, project } = fixture(t);
  const tool = lead('owner', project('owner'));
  const original = await tool.execute(input);
  const moved = { ...input.questions[0], id: 'Q2', decisionId: original.details.created[0] };
  await assert.rejects(tool.execute({ ...input, questions: [moved] }), { code: 'DECISION_MISMATCH' });
  assert.deepEqual(store.readSnapshot().closures, []);
});

test('buildViewModel loads board-v1/plans lock-free with per-project decision isolation and takeover precedence', async t => {
  const { store, input, lead, project } = fixture(t);
  const now = 1700000001000;
  const aProj = project('a', 0);
  const bProj = project('b', 1);
  const first = await lead('a', aProj).execute({ ...input, goal: 'goal-a' });
  const second = await lead('b', bProj).execute({ ...input, goal: 'goal-b' });
  store.replace('sessions/a/meta.json', { ...store.readRecord('sessions/a/meta.json'), lastActivityAt: now });
  store.replace('sessions/b/meta.json', { ...store.readRecord('sessions/b/meta.json'), lastActivityAt: now });
  store.replace('sessions/unbound/meta.json', { sessionId: 'unbound', lastActivityAt: now });
  assert.equal(applyBoardAnswer(store, { id: first.details.created[0], sessionId: 'a', option: 'B' }).ok, true);

  const vm = withBoardLock(store, () => buildViewModel(store.readSnapshot(), now, { stateDir: store.root }));
  const byId = new Map(vm.sessions.map(s => [s.id, s]));
  assert.equal(byId.get('a').plan.goal, 'goal-a');
  assert.equal(byId.get('a').plan.questions[0].state, 'answered');
  assert.equal(byId.get('a').plan.questions[0].option, 'B');
  assert.equal(byId.get('b').plan.goal, 'goal-b');
  assert.equal(byId.get('b').plan.questions[0].state, 'open');
  assert.equal(byId.get('b').plan.questions[0].decisionId, second.details.created[0]);
  assert.equal(byId.get('unbound').plan, undefined);

  store.replace('sessions/a/meta.json', { ...store.readRecord('sessions/a/meta.json'), hostPid: 2147480000 });
  await lead('a2', aProj).execute({ ...input, goal: 'goal-a2' });
  store.replace('sessions/a2/meta.json', { ...store.readRecord('sessions/a2/meta.json'), lastActivityAt: now + 10 });
  const after = buildViewModel(store.readSnapshot(), now + 20, { stateDir: store.root });
  const afterById = new Map(after.sessions.map(s => [s.id, s]));
  assert.equal(afterById.get('a2').plan.goal, 'goal-a2');
  assert.equal(afterById.get('a').plan, undefined);
});

test('buildViewModel honors projectBindings rollback and tombstones while preserving legacy plan fallback', async t => {
  const { store, input, lead, project } = fixture(t);
  const now = 1700000001000;
  const projId = project('bound', 0);
  await lead('bound', projId).execute({ ...input, goal: 'board-plan' });
  await lead('legacy').execute({ ...input, goal: 'legacy-plan' });
  store.replace('sessions/bound/meta.json', { ...store.readRecord('sessions/bound/meta.json'), lastActivityAt: now });
  store.replace('sessions/legacy/meta.json', { ...store.readRecord('sessions/legacy/meta.json'), lastActivityAt: now });

  const initial = new Map(buildViewModel(store.readSnapshot(), now, { stateDir: store.root }).sessions.map(s => [s.id, s]));
  assert.equal(initial.get('bound').plan.goal, 'board-plan');
  assert.equal(initial.get('legacy').plan.goal, 'legacy-plan');

  store.replace('board-v1/flags.json', { projectBindings: false });
  const rolledBack = new Map(buildViewModel(store.readSnapshot(), now, { stateDir: store.root }).sessions.map(s => [s.id, s]));
  assert.equal(rolledBack.get('bound').plan, undefined);
  assert.equal(rolledBack.get('legacy').plan.goal, 'legacy-plan');

  store.replace('board-v1/flags.json', { projectBindings: true });
  tombstoneProject(store, { projectId: projId, expectedRevision: 1, requestId: randomUUID() });
  const tombstoned = new Map(buildViewModel(store.readSnapshot(), now, { stateDir: store.root }).sessions.map(s => [s.id, s]));
  assert.equal(tombstoned.get('bound').plan, undefined);
  assert.equal(tombstoned.get('legacy').plan.goal, 'legacy-plan');
});
