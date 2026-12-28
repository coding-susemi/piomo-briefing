import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tempDir } from './helpers/temp.mjs';
import { openStore } from '../src/store.mjs';
import { applyBoardAnswer } from '../src/decide.mjs';
import { readBoardFlags, readBoardRecord, replaceBoardRecord, withBoardLock } from '../src/board-ledger.mjs';
import { createProject, planInstanceOf, readProjectRegistry, resolveProject, tombstoneProject } from '../src/project-registry.mjs';
import { bindAssignee, rebindTriage, resolveAssignee, routeAssignee } from '../src/assignee-registry.mjs';
import { readOfficeTelemetry, recordOfficeTelemetry } from '../src/office-telemetry.mjs';

const state = t => openStore(tempDir(t, 'board-registry-').dir);
const stale = { pid: 2147480000, at: 1, nonce: 'dead' };
const create = () => ({ requestId: randomUUID(), expectedRevision: 0, name: 'Work', ownerSessionId: 'lead' });
const cas = expectedRevision => ({ expectedRevision, requestId: randomUUID() });

test('unsafe ledger paths cannot redirect writes into legacy state or a Windows device', t => {
  const store = state(t);
  store.writeNew('sessions/a/meta.json', { sessionId: 'a' });
  for (const path of ['sessions/a/meta.json', 'board-v1/../sessions/a/meta.json', 'board-v1/aux.json',
    'board-v1/C:/state.json', 'board-v1/..\\sessions\\a\\meta.json', 'board-v1/alias.json:data']) {
    assert.throws(() => replaceBoardRecord(store, path, { private: true }), { code: 'BAD_PATH' });
  }
  assert.deepEqual(store.readRecord('sessions/a/meta.json'), { sessionId: 'a' });
});

test('office counters reject private keys and values before writing; accepted tuples accumulate independently', t => {
  const store = state(t);
  const event = { action: 'open_convo', source: 'hub', outcome: 'success' };
  for (const extra of [{ path: 'c:/private' }, { sessionId: 'sid' }, { workerId: 'worker' }, { text: 'secret' },
    { action: 'c:/private' }, { source: 'session-42' }, { outcome: 'private comment' }]) {
    assert.throws(() => recordOfficeTelemetry(store, { ...event, ...extra }), { code: 'BAD_TELEMETRY' });
  }
  assert.equal(store.readText('board-v1/office-telemetry.json'), null);
  recordOfficeTelemetry(store, event);
  recordOfficeTelemetry(store, { ...event, outcome: 'blocked' });
  recordOfficeTelemetry(store, event);
  assert.deepEqual(readOfficeTelemetry(store), { 'open_convo:hub:success': 2, 'open_convo:hub:blocked': 1 });
});

function target(store, projectId, sessionId) {
  const incarnationId = randomUUID();
  store.replace(`sessions/${sessionId}/meta.json`, { sessionId, projectId, hostPid: process.pid,
    answerKinds: ['feedback'], incarnationId });
  return { projectId, assigneeSessionId: sessionId, incarnationId };
}

test('a stage overrides the project default, not ownership; a restarted target must be rebound', t => {
  const store = state(t);
  const { projectId } = createProject(store, create());
  bindAssignee(store, { ...cas(1), ...target(store, projectId, 'default') });
  bindAssignee(store, { ...cas(2), ...target(store, projectId, 'reviewer'), stageId: 'review' });
  assert.equal(resolveAssignee(store, { projectId, stageId: 'test' }).assigneeSessionId, 'default');
  assert.equal(resolveAssignee(store, { projectId, stageId: 'review' }).assigneeSessionId, 'reviewer');
  assert.equal(resolveProject(readProjectRegistry(store), projectId).ownerSessionId, 'lead');
  target(store, projectId, 'reviewer');
  const result = routeAssignee(store, { ...cas(3), projectId, stageId: 'review', itemId: 'item' });
  assert.equal(result.reason, 'STALE_INCARNATION');
  assert.equal(readProjectRegistry(store).triage[0].itemId, 'item');
});

test('failed rebind retains Dori item and revision; capable rebind releases exactly that item', t => {
  const store = state(t);
  const { projectId } = createProject(store, create());
  const item = routeAssignee(store, { ...cas(1), itemId: 'unmapped', stageId: 'design' });
  assert.equal(item.routeState, 'triage');
  const binding = target(store, projectId, 'design');
  const request = { ...cas(2), triageId: item.triageId, ...binding };
  assert.throws(() => rebindTriage(store, { ...request, incarnationId: randomUUID() }), { code: 'STALE_INCARNATION' });
  assert.equal(readProjectRegistry(store).triage[0].itemId, 'unmapped');
  assert.equal(rebindTriage(store, request).assigneeSessionId, 'design');
  assert.deepEqual(readProjectRegistry(store).triage, []);
  assert.equal(resolveAssignee(store, { projectId, stageId: 'design', capability: 'text' }).reason, 'UNSUPPORTED');
  target(store, `prj_${randomUUID()}`, 'design');
  assert.equal(routeAssignee(store, { ...cas(3), itemId: 'conflict', projectId, stageId: 'design' }).reason, 'CONFLICT');
});

test('stale revisions and replayed requests cannot allocate another project or consume a revision', t => {
  const store = state(t);
  const request = create();
  const project = createProject(store, request);
  const before = store.readText('board-v1/registry.json');
  assert.throws(() => createProject(store, create()), { status: 409, code: 'STALE' });
  assert.throws(() => createProject(store, { ...request, expectedRevision: project.revision, name: 'other' }),
    { status: 409, code: 'REQUEST_ID_CONFLICT' });
  assert.equal(store.readText('board-v1/registry.json'), before);
});

test('a tombstone remains addressable as deleted and a matching name cannot revive it or bind legacy data', t => {
  const store = state(t);
  const { projectId } = createProject(store, create());
  tombstoneProject(store, { projectId, expectedRevision: 1, requestId: randomUUID() });
  const next = createProject(store, { ...create(), expectedRevision: 2 });
  const registry = readProjectRegistry(store);
  assert.throws(() => resolveProject(registry, projectId), { code: 'DELETED' });
  assert.throws(() => resolveProject(registry), { code: 'LEGACY_UNRESOLVED' });
  assert.notEqual(next.projectId, projectId);
});

test('a corrupt registry cannot be reset by a registration', t => {
  const store = state(t);
  for (const bad of ['{bad', '{}', 'null']) {
    store.replace('board-v1/registry.json', bad);
    assert.throws(() => createProject(store, create()), { code: 'IO_ERROR' });
    assert.equal(store.readText('board-v1/registry.json'), bad);
  }
});

test('plan identity normalizes path spelling but binds owner, full path, and content', t => {
  const { projectId } = createProject(state(t), create());
  const plan = { projectId, fullPath: 'C:/abc/.omo/plans/é.md', ownerSessionId: 'a', sourceHash: '0'.repeat(64) };
  const id = planInstanceOf(plan);
  assert.equal(planInstanceOf({ ...plan, fullPath: 'c:\\ABC\\.omo\\plans\\e\u0301.md' }), id);
  for (const change of [{ ownerSessionId: 'b' }, { fullPath: 'C:/abc/.omo/drafts/é.md' }, { sourceHash: 'a'.repeat(64) }]) {
    assert.notEqual(planInstanceOf({ ...plan, ...change }), id);
  }
  for (const fullPath of ['../plans/x.md', 'C:/../.omo/plans/x.md', 'C:/a/.omo/plans/x.md:alias.md']) {
    assert.throws(() => planInstanceOf({ ...plan, fullPath }), { code: 'BAD_PATH' });
  }
});

test('dead writer and unanswered stale claim recover; closure excludes a racing board answer', t => {
  const store = state(t);
  const id = store.allocDecisionId({ sessionId: 'a', options: { A: { text: 'yes' } } });
  store.writeNew('board-v1/write.lock', stale);
  store.writeNew('claims/000001.json', { ...stale, id });
  const answer = () => applyBoardAnswer(store, { id, sessionId: 'a', option: 'A' });
  withBoardLock(store, claim => claim(id, () => {
    assert.equal(answer().ok, false);
    store.writeNew('decision-closures/000001.json', { id, reason: 'superseded' });
  }));
  assert.equal(answer().code, 'CLOSED');
  assert.equal(store.readText('claims/000001.json'), null);
  assert.equal(store.readText('board-v1/write.lock'), null);
  assert.deepEqual(store.readSnapshot().answers, []);
});

test('a live writer excludes a second writer, but not snapshot readers; release respects a replacement nonce', t => {
  const store = state(t);
  const replacement = { pid: process.pid, at: 1, nonce: randomUUID() };
  store.replace('board-v1/flags.json', { officeHidden: false });
  withBoardLock(store, () => {
    assert.throws(() => withBoardLock(store, () => assert.fail()), { code: 'BUSY' });
    assert.equal(readBoardFlags(store).officeHidden, false);
    store.replace('board-v1/write.lock', replacement);
  });
  assert.deepEqual(store.readRecord('board-v1/write.lock'), replacement);
});

test('invalid or oversized flags disable writes, unlike a missing override; corrupt records are not absent', t => {
  const store = state(t);
  const file = 'board-v1/flags.json';
  assert.equal(readBoardRecord(store, file), null);
  assert.equal(readBoardFlags(store).notifications, false);
  assert.equal(readBoardFlags(store).lessonPromotion, false);
  for (const value of ['{', 'null', '[]', ' '.repeat(16385)]) {
    store.replace(file, value);
    assert.throws(() => readBoardRecord(store, file, 16384), { code: 'IO_ERROR' });
    assert.equal(Object.values(readBoardFlags(store)).some(Boolean), false);
  }
  store.replace(file, { notifications: true, projectBindings: 'false' });
  assert.equal(readBoardFlags(store).notifications, false);
});
