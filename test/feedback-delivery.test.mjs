import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';
import { createProject } from '../src/project-registry.mjs';
import { bindAssignee } from '../src/assignee-registry.mjs';
import { acceptFeedback, applyFeedbackAction, readFeedback } from '../src/feedback-store.mjs';
import { createDeliverer } from '../src/deliver.mjs';
import { gcAssets } from '../src/assets.mjs';
import { tempDir } from './helpers/temp.mjs';
import { makeFakeSession, deliveryEntry } from './helpers/fake-session.mjs';

const imageBytes = fs.readFileSync(new URL('./fixtures/board-assets/84fecfda2b6702dc6015b4307ae048524399b4d6493664f11ecc3fc124a7ce37.png', import.meta.url));
const at = Date.UTC(2026, 10, 1);

function rig(t, options = {}) {
  const { dir, onDispose } = tempDir(t, 'feedback-delivery-');
  const store = openStore(dir);
  const sessionId = 'lead';
  const incarnationId = randomUUID();
  const { projectId } = createProject(store, { name: 'demo', ownerSessionId: sessionId, requestId: randomUUID(), expectedRevision: 0 });
  const meta = { projectId, sessionId, incarnationId, hostPid: process.pid, answerKinds: ['feedback'] };
  store.replace('sessions/lead/meta.json', meta);
  bindAssignee(store, { projectId, assigneeSessionId: sessionId, incarnationId, expectedRevision: 1, requestId: randomUUID() });
  const feedbackId = randomUUID();
  const pins = Array.from({ length: options.count ?? 1 }, (_, i) => ({ pinId: randomUUID(), x: 0.1, y: 0.2, text: `pin ${i}` }));
  const ids = pins.map(p => `fb-${feedbackId}-${p.pinId}-r0`);
  const session = options.session ?? makeFakeSession();
  const branch = [];
  const ctx = { isIdle: () => true, sessionManager: { getBranch: () => branch } };
  const start = () => {
    const d = createDeliverer({
      store, pi: { session }, getSessionId: () => sessionId, getMeta: () => meta,
      now: () => at + 100, enabled: () => true, refresh() {}, saveMeta() {},
      watch: options.watch ?? false, fs: options.fs,
    });
    onDispose(() => d.dispose());
    return { wake: () => d.wake(ctx, 'input'), dispose: d.dispose };
  };
  const accept = () => acceptFeedback(store,
    { projectId, feedbackId, pins, redactionBoxes: [], redactionReviewed: true, imageBytes }, at);
  const read = () => readFeedback(store, feedbackId);
  const act = (i, action) => applyFeedbackAction(store,
    { projectId, feedbackId, pinId: pins[i].pinId, expectedRevision: read().revision, action }, at + 200);
  return { dir, store, meta, session, branch, ids, ctx, start, accept, read, act };
}

test('restart reconciles pending and acknowledged rounds; only the reopened pin reaches the same session again', async t => {
  const { start, session, ids, accept, act, read } = rig(t, { count: 3 });
  accept();
  const first = start();
  await first.wake();
  await first.dispose();
  const second = start();
  await second.wake();
  assert.deepEqual(session.calls.map(c => c.delivery_id), ids);
  for (const id of ids) session.emit(id);
  await second.wake();
  for (const action of ['in_progress', 'review_requested', 'resolve', 'confirm_resolved', 'reopen']) act(1, action);
  const reopened = ids[1].replace(/r0$/, 'r1');
  await second.wake();
  assert.deepEqual(session.calls.map(c => c.delivery_id), [...ids, reopened]);
  session.emit(reopened);
  await second.dispose();
  const resumed = start();
  await resumed.wake();
  assert.deepEqual(read().pins.map(p => [p.receipt.deliveryId, p.receipt.proven]),
    [[ids[0], true], [reopened, true], [ids[2], true]]);
  assert.deepEqual(session.listAdmittedDeliveries().pending, []);
  assert.deepEqual(session.calls.map(c => c.delivery_id), [...ids, reopened]);
});

test('HTTP success and proven:false are not acknowledgements; retry affects just the failed pin', async t => {
  const session = makeFakeSession({ script: ['started', 200, 'started'] });
  const { start, accept, read, ids, branch, act } = rig(t, { session, count: 3 });
  const { wake } = start();
  accept();
  assert.equal(accept().status, 200);
  assert.deepEqual(read().pins.map(p => p.receipt.dispatchedAt), [null, null, null]);
  await wake();
  session.emit(ids[0]);
  branch.push(deliveryEntry(ids[2], { proven: false }));
  await wake();
  const states = read().pins.map(p => [p.receipt.acceptedAt, p.receipt.dispatchedAt, p.receipt.proven]);
  assert.deepEqual(states, [[at, at + 100, true], [at, null, false], [at, at + 100, false]]);
  assert.throws(() => act(0, 'retry'), { code: 'BAD_TRANSITION' });
  act(1, 'retry');
  branch.push(deliveryEntry(ids[2]));
  await wake();
  assert.deepEqual(session.calls.map(c => c.delivery_id), [...ids, ids[1]]);
  assert.equal(read().pins[2].receipt.source, 'session_control_delivery');
  assert.equal(read().pins[0].receipt.source, 'emitted');
});

test('a failed transcript append requires pin retry and never demotes an acknowledged sibling', async t => {
  const { start, accept, session, ids, act, read } = rig(t, { count: 2 });
  accept();
  const { wake } = start();
  await wake();
  session.fail(ids[0]);
  session.emit(ids[1]);
  await wake();
  session.settleRun();
  await wake();
  assert.deepEqual(session.listAdmittedDeliveries().pending, []);
  act(0, 'retry');
  await wake();
  assert.deepEqual(session.listAdmittedDeliveries().pending, [ids[0]]);
  assert.equal(read().pins[1].receipt.proven, true);
});

test('restart with unavailable branch waits for proof instead of re-admitting an already emitted round', async t => {
  const { start, session, ids, ctx, accept, read } = rig(t);
  accept();
  const delivery = start();
  await delivery.wake();
  await delivery.dispose();
  // A fresh runtime has an empty in-memory queue; its persisted branch is still loading.
  Object.assign(session, makeFakeSession());
  ctx.sessionManager.getBranch = () => undefined;
  const resumed = start();
  await resumed.wake();
  assert.deepEqual(session.listAdmittedDeliveries().pending, []);
  ctx.sessionManager.getBranch = () => [deliveryEntry(ids[0])];
  await resumed.wake();
  assert.equal(read().pins[0].receipt.proven, true);
  assert.deepEqual(session.calls, []);
});

test('busy, stale-incarnation and disabled targets do not receive private pin text', async t => {
  const { store, meta, start, ctx, session, accept, ids } = rig(t);
  accept();
  const { wake } = start();
  ctx.isIdle = () => false;
  await wake();
  ctx.isIdle = () => true;
  store.replace('sessions/lead/meta.json', { ...meta, incarnationId: randomUUID() });
  await wake();
  store.replace('sessions/lead/meta.json', meta);
  store.replace('board-v1/flags.json', { visualFeedbackWrite: false });
  await wake();
  assert.deepEqual(session.calls, []);
  store.replace('board-v1/flags.json', { visualFeedbackWrite: true });
  await wake();
  assert.deepEqual(session.listAdmittedDeliveries().pending, ids);
});

test('in-flight delivery keeps a deleted image alive until transcript proof arrives', async t => {
  const { start, session, ids, accept, act, dir, read } = rig(t);
  accept();
  const { wake } = start();
  await wake();
  act(0, 'delete');
  const later = at + 3 * 86_400_000;
  assert.deepEqual(gcAssets(dir, later).removed, []);
  session.emit(ids[0]);
  await wake();
  assert.deepEqual(gcAssets(dir, later).removed, [`${read().image.sha256}.png`]);
});

test('every pending round retains the deleted PNG across reopen and restart until the final proof', async t => {
  const { start, session, ids, accept, act, dir, read } = rig(t);
  accept();
  const first = start();
  await first.wake();
  const reopen = () => {
    for (const action of ['in_progress', 'review_requested', 'resolve', 'reopen']) act(0, action);
  };
  reopen();
  await first.wake();
  const second = ids[0].replace(/r0$/, 'r1');
  reopen();
  act(0, 'delete');
  await first.dispose();
  const resumed = start();
  await resumed.wake();
  const later = at + 200 + 86_400_000;
  assert.deepEqual(session.listAdmittedDeliveries().pending, [ids[0], second]);
  assert.deepEqual(gcAssets(dir, later).removed, []);
  session.emit(second);
  await resumed.wake();
  assert.deepEqual(gcAssets(dir, later).removed, [], 'pending r0 must retain PNG');
  session.emit(ids[0]);
  await resumed.wake();
  assert.deepEqual(gcAssets(dir, later).removed, [`${read().image.sha256}.png`]);
  assert.deepEqual(session.calls.map(c => c.delivery_id), [ids[0], second]);
  assert.equal(read().pins[0].receipt.proven, false, 'older proof cannot acknowledge the new round');
});

test('retry before settlement survives a stale failure, another wake and restart without re-sending siblings', async t => {
  const { start, session, ids, accept, act, read } = rig(t, { count: 3 });
  accept();
  const first = start();
  await first.wake();
  session.emit(ids[0]);
  session.fail(ids[1]);
  session.emit(ids[2]);
  await first.wake();
  act(1, 'retry');
  await first.wake();
  assert.deepEqual(session.calls.map(c => c.delivery_id), ids);
  session.settleRun();
  await first.dispose();
  const resumed = start();
  await resumed.wake();
  await resumed.wake();
  assert.deepEqual(session.calls.map(c => c.delivery_id), [...ids, ids[1]]);
  assert.equal(read().pins[1].receipt.failed, false);
  session.fail(ids[1]);
  await resumed.wake();
  session.settleRun();
  await resumed.wake();
  assert.deepEqual(session.listAdmittedDeliveries().pending, [], 'a new failure needs a fresh retry');
  assert.equal(read().pins[1].receipt.failed, true);
});

test('recursive intake watch wakes an idle session without another event', { timeout: 6000 }, async t => {
  const { start, session, ids, accept, dir } = rig(t, { watch: true });
  fs.mkdirSync(join(dir, 'board-v1/intake'));
  const delivery = start();
  await delivery.wake();
  const next = session.nextAdmit(4000);
  accept();
  assert.equal((await next).delivery_id, ids[0]);
});

test('poll fallback detects a newly created intake, resumes pending work once and stops on dispose', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const faulty = { ...fs, watch(path, ...args) {
    if (path.endsWith('intake')) throw Object.assign(new Error('unavailable'), { code: 'ENOSYS' });
    return fs.watch(path, ...args);
  } };
  const { start, session, ids, accept, read } = rig(t, { watch: true, fs: faulty });
  const delivery = start();
  await delivery.wake();
  accept();
  t.mock.timers.tick(4000);
  assert.deepEqual(session.calls.map(c => c.delivery_id), ids);
  await delivery.dispose();
  session.emit(ids[0]);
  t.mock.timers.tick(4000);
  assert.equal(read().pins[0].receipt.proven, false);
  await start().wake();
  assert.equal(read().pins[0].receipt.proven, true);
});
