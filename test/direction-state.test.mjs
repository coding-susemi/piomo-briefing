import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './helpers/temp.mjs';
import { openStore } from '../src/store.mjs';
import {
  applyDirectionAction, DirectionStateError, readDirectionOwnerState, withDirectionLock,
  DIRECTION_LOCK_PATH as lock, DIRECTION_OWNER_PATH as owner,
} from '../src/direction-state.mjs';

const fixture = t => openStore(tempDir(t, 'direction-state-').dir);
const targetId = `dh_${'a'.repeat(32)}`;
const version = 'b'.repeat(64);
const target = { targetId, version, projectKey: 'demo' };
const context = { now: 1234, resolveAuthoritativeTarget: id => id === targetId ? target : null, canReadProject: key => key === 'demo' };
const request = (action = 'ack', expectedRevision = 0, extra = {}) =>
  ({ action, expectedRevision, targetId, requestId: randomUUID(), expectedVersion: version, ...extra });
const empty = { schema: 1, revision: 0, updatedAt: null, marks: {}, memos: [], requests: [] };
const degraded = err => err instanceof DirectionStateError && [500, 503].includes(err.status);
const rejected = (code, status) => err => err instanceof DirectionStateError && err.code === code && err.status === status;

function preserves(store, run, error) {
  const path = join(store.root, owner);
  const bytes = fs.readFileSync(path);
  assert.throws(run, error);
  assert.deepEqual(fs.readFileSync(path), bytes);
}

test('normalized retries return the original receipt without consuming a revision or adding a memo', t => {
  const store = fixture(t);
  assert.deepEqual(readDirectionOwnerState(store), empty);
  assert.deepEqual(fs.readdirSync(store.root), []);
  const body = request('memo_add', 0, { text: '  Ａfter review  ' });
  const first = applyDirectionAction(store, body, context);
  const { memoId } = first;
  assert.equal(first.revision, 1);
  assert.equal(first.state.memos[0].text, 'After review');
  const replay = () => applyDirectionAction(store, { ...body, text: 'After review' }, context);
  const before = store.readText(owner);
  assert.deepEqual(replay(), { ok: true, duplicate: true, memoId, revision: 1, state: first.state });
  assert.equal(store.readText(owner), before);
  const complete = applyDirectionAction(store, request('memo_complete', 1, { memoId }), context);
  assert.equal(complete.state.memos[0].completedAt, context.now);
  assert.equal(applyDirectionAction(store, request('ack', 2), context).revision, 3);
  assert.equal(applyDirectionAction(store, request('bookmark', 3), context).revision, 4);
  const removed = applyDirectionAction(store, request('memo_remove', 4, { memoId }), context);
  assert.deepEqual(removed.state.memos, []);
  assert.deepEqual(removed.state.marks[targetId], { ack: version, bookmark: true });
  assert.deepEqual(removed.state.requests.map(r => r.revision), [1, 2, 3, 4, 5]);
  assert.deepEqual(replay(), { ok: true, duplicate: true, memoId, revision: 1, state: removed.state });
  assert.deepEqual(fs.readdirSync(store.root, { recursive: true }).sort(), ['direction-hub', join('direction-hub', 'owner.json')]);
});

test('independent marks can be undone without clearing another mark', t => {
  const store = fixture(t);
  const actions = ['bookmark', 'ack', 'defer', 'unack', 'unbookmark', 'undefer'];
  const states = actions.map((action, i) => applyDirectionAction(store, request(action, i), context).state);
  assert.deepEqual(states[3].marks[targetId], { defer: version, bookmark: true });
  assert.deepEqual(states[4].marks[targetId], { defer: version });
  assert.deepEqual(states[5].marks, {});
});

test('wrong action fields, malformed IDs and non-integer revisions leave the owner file untouched', t => {
  const store = fixture(t);
  store.writeNew(owner, empty);
  for (const change of [{ action: 'unknown' }, { action: 'constructor' }, { requestId: 'AAAAAAAA-1111-4000-8000-111111111111' },
    { targetId: [targetId] }, { expectedVersion: version.toUpperCase() }, { expectedRevision: -1 }, { expectedRevision: 0.5 },
    { text: 'unexpected' }, { action: 'memo_add' }, { action: 'memo_add', text: 'ok', extra: 1 },
    { action: 'memo_complete', memoId: 'bad' }, { action: 'memo_remove', memoId: randomUUID(), text: null }]) {
    preserves(store, () => applyDirectionAction(store, request('ack', 0, change), context), rejected('BAD_PAYLOAD', 400));
  }
});

test('unsafe, empty or oversized memos never enter state; 500 supplementary characters fit', t => {
  const store = fixture(t);
  store.writeNew(owner, empty);
  const add = text => applyDirectionAction(store, request('memo_add', 0, { text }), context);
  for (const text of [' ', null, 'x'.repeat(501), 'a\n', '\tx', 'x\0y', '\x7f', 'a\u0085b', 'a\u009bb', 'token=unsafe',
    'ｓｋ－abcdefghijklmn', 'c:\\private\\data', '/home/person/name', 'ghp_abcdefghijklmn']) {
    preserves(store, () => add(text), rejected('BAD_TEXT', 400));
  }
  assert.equal(add('😀'.repeat(500)).state.memos[0].text, '😀'.repeat(500));
});

for (const [code, text] of [['NEL', 'a\u0085b'], ['CSI', 'a\u009bb']]) {
  test(`persisted C1 ${code} in an otherwise valid memo fails closed`, t => {
    const store = fixture(t);
    const { state } = applyDirectionAction(store, request('memo_add', 0, { text: 'safe' }), context);
    store.replace(owner, { ...state, memos: [{ ...state.memos[0], text }] });
    preserves(store, () => readDirectionOwnerState(store), degraded);
  });
}

test('conflicting replay, stale CAS, missing sources, permission and blocking decisions fail without writing', t => {
  const store = fixture(t);
  const first = request('memo_add', 0, { text: 'review' });
  const { memoId } = applyDirectionAction(store, first, context);
  for (const [body, overrides, error] of [
    [{ ...first, text: 'changed' }, {}, rejected('REQUEST_ID_CONFLICT', 409)],
    [{ ...first, expectedRevision: 1 }, {}, rejected('REQUEST_ID_CONFLICT', 409)],
    [request(), {}, rejected('STALE', 409)],
    [request('ack', 1, { expectedVersion: 'c'.repeat(64) }), {}, rejected('STALE', 409)],
    [request('ack', 1), { canReadProject: () => false }, rejected('UNAUTHORIZED', 403)],
    [request('ack', 1), { resolveAuthoritativeTarget: () => null }, rejected('NOT_FOUND', 404)],
    [request('ack', 1), { resolveAuthoritativeTarget: () => { throw new Error('offline'); } }, rejected('SOURCE_UNAVAILABLE', 503)],
    [request('ack', 1), { resolveAuthoritativeTarget: () => ({ unavailable: true }) }, rejected('SOURCE_UNAVAILABLE', 503)],
    [request('defer', 1), { resolveAuthoritativeTarget: () => ({ ...target, tier: 1, blocking: true }) }, rejected('BLOCKING_DECISION', 409)],
    [request('memo_remove', 1, { targetId: `dh_${'f'.repeat(32)}`, memoId }),
      { resolveAuthoritativeTarget: id => ({ ...target, targetId: id }) }, rejected('NOT_FOUND', 404)],
  ]) preserves(store, () => applyDirectionAction(store, body, { ...context, ...overrides }), error);
});

test('malformed, incompatible and oversized records cannot become empty initial state', t => {
  const store = fixture(t);
  for (const bad of ['{', 'null', {}, { ...empty, schema: 2 }, { ...empty, revision: -1 }, { ...empty, marks: [] },
    { ...empty, marks: { [targetId]: { ack: true } } }, { ...empty, memos: [{}] }, { ...empty, requests: [{}] },
    JSON.stringify(empty) + ' '.repeat(2 * 1024 * 1024)]) {
    store.replace(owner, bad);
    assert.throws(() => readDirectionOwnerState(store), degraded);
    preserves(store, () => applyDirectionAction(store, request(), context), degraded);
  }
});

test('a file in place of direction-hub is not a missing owner even when store.readText says null', t => {
  const store = fixture(t);
  store.writeNew('direction-hub', 'not a directory');
  assert.equal(store.readText(owner, { maxBytes: 2 * 1024 * 1024 }), null);
  assert.throws(() => readDirectionOwnerState(store), degraded);
  assert.throws(() => applyDirectionAction(store, request(), context), degraded);
  assert.equal(store.readText('direction-hub'), 'not a directory');
});

test('an owner directory or junction and a redirected parent cannot expose or change another store', t => {
  const outside = fixture(t);
  outside.writeNew('owner.json', empty);
  for (const path of ['direction-hub', owner, 'directory']) {
    const store = fixture(t);
    fs.mkdirSync(join(store.root, 'direction-hub'), { recursive: true });
    if (path === 'directory') fs.mkdirSync(join(store.root, owner));
    else {
      if (path === 'direction-hub') fs.rmdirSync(join(store.root, path));
      fs.symlinkSync(outside.root, join(store.root, path), 'junction');
    }
    assert.throws(() => readDirectionOwnerState(store), degraded);
    assert.throws(() => applyDirectionAction(store, request(), context), degraded);
    assert.deepEqual(fs.readdirSync(outside.root), ['owner.json']);
    assert.deepEqual(outside.readRecord('owner.json'), empty);
  }
});

test('linked owner files are refused without replacing the link', t => {
  const store = fixture(t);
  store.writeNew('other.json', empty);
  fs.mkdirSync(join(store.root, 'direction-hub'));
  const link = join(store.root, owner);
  try { fs.symlinkSync(join(store.root, 'other.json'), link, 'file'); }
  catch (err) {
    if (process.platform !== 'win32' || err.code !== 'EPERM') throw err;
    t.diagnostic('File symlink privilege denied; testing a Windows junction at owner.json');
    fs.symlinkSync(store.root, link, 'junction');
  }
  assert.throws(() => readDirectionOwnerState(store), degraded);
  assert.throws(() => applyDirectionAction(store, request(), context), degraded);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(store.readRecord('other.json'), empty);
});

test('owner disappearance after lstat, access errors and failed commit preserve prior bytes', t => {
  const store = fixture(t);
  store.writeNew(owner, empty);
  const denied = () => { throw Object.assign(new Error('access'), { code: 'EACCES' }); };
  for (const fault of [() => null, denied]) {
    const broken = { ...store, readText: (rel, opts) => rel === owner ? fault() : store.readText(rel, opts) };
    preserves(store, () => applyDirectionAction(broken, request(), context), degraded);
  }
  const broken = openStore(store.root, { fs: { ...fs, renameSync: denied }, sleep: () => {} });
  preserves(store, () => applyDirectionAction(broken, request(), context), degraded);
  assert.deepEqual(fs.readdirSync(join(store.root, 'direction-hub')), ['owner.json']);
});

const dead = { pid: 2147480000, nonce: 'gone', at: 1 };
test('an inconclusive PID probe is not proof of a dead owner', t => {
  const store = fixture(t);
  store.writeNew(owner, empty);
  store.writeNew(lock, dead);
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error('unknown'), { code: 'EINVAL' }); });
  preserves(store, () => applyDirectionAction(store, request(), context), rejected('BUSY', 429));
  assert.deepEqual(store.readRecord(lock), dead);
});

test('a lock replaced during target resolution prevents commit and survives release', t => {
  const store = fixture(t);
  store.writeNew(owner, empty);
  const resolveAuthoritativeTarget = () => { store.replace(lock, dead); return target; };
  preserves(store, () => applyDirectionAction(store, request(), { ...context, resolveAuthoritativeTarget }), rejected('BUSY', 429));
  assert.deepEqual(store.readRecord(lock), dead);
});

test('invalid or live locks survive contention; only a verified dead writer leaves a tombstone', t => {
  const store = fixture(t);
  store.writeNew(owner, empty);
  for (const bad of ['{', '', 'x'.repeat(4097), { ...dead, pid: 0 }, { ...dead, pid: process.pid },
    { ...dead, nonce: '../escape' }, { ...dead, at: null }, { ...dead, pid: Number.MAX_SAFE_INTEGER }]) {
    store.replace(lock, bad);
    const before = store.readText(lock);
    preserves(store, () => applyDirectionAction(store, request(), context), rejected('BUSY', 429));
    assert.equal(store.readText(lock), before);
  }
  store.replace(lock, dead);
  assert.equal(applyDirectionAction(store, request(), context).revision, 1);
  assert.deepEqual(store.readRecord(`${lock}.stale-gone`), dead);
  assert.equal(store.readText(lock), null);
});

test('another process cannot take a live transaction during authoritative resolution', t => {
  const store = fixture(t);
  store.writeNew(owner, empty);
  const contender = `
    import { openStore } from './src/store.mjs';
    import { withDirectionLock } from './src/direction-state.mjs';
    try { withDirectionLock(openStore(process.argv[1]), () => process.stdout.write('won')); }
    catch (e) { process.stdout.write(e.status + ':' + e.code); }`;
  const result = applyDirectionAction(store, request(), { ...context, resolveAuthoritativeTarget() {
    const reply = execFileSync(process.execPath, ['--input-type=module', '-e', contender, store.root],
      { cwd: new URL('../', import.meta.url), timeout: 10000, encoding: 'utf8' });
    assert.equal(reply, '429:BUSY');
    return target;
  } });
  assert.equal(result.revision, 1);
});

test('release never unlinks a replacement with a different nonce or PID', t => {
  for (const change of [{ nonce: randomUUID() }, { pid: dead.pid }]) {
    const store = fixture(t);
    const replacement = withDirectionLock(store, () => {
      const other = { ...store.readRecord(lock), ...change };
      store.replace(lock, other);
      return other;
    });
    assert.deepEqual(store.readRecord(lock), replacement);
  }
});

test('rolling receipts retain exactly the newest 512 revisions without pruning earlier content', t => {
  const store = fixture(t);
  const first = request('memo_add', 0, { text: 'keep me' });
  applyDirectionAction(store, first, context);
  for (let i = 1; i <= 512; i++) applyDirectionAction(store, request('ack', i), context);
  const state = readDirectionOwnerState(store);
  assert.deepEqual(state.requests.map(r => r.revision), Array.from({ length: 512 }, (_, i) => i + 2));
  assert.equal(state.memos[0].text, 'keep me');
  preserves(store, () => applyDirectionAction(store, first, context), rejected('STALE', 409));
});

test('a commit exceeding 2 MiB fails atomically instead of dropping memos or bookmarks', t => {
  const store = fixture(t);
  const text = '😀'.repeat(500);
  const { state } = applyDirectionAction(store, request('memo_add', 0, { text }), context);
  const memo = state.memos[0];
  const size = memos => Buffer.byteLength(JSON.stringify({ ...state, memos, marks: { [targetId]: { bookmark: true } } }, null, 2)) + 1;
  const count = 1 + Math.floor((2 * 1024 * 1024 - size([memo])) / (size([memo, memo]) - size([memo])));
  const memos = Array.from({ length: count }, () => ({ ...memo, memoId: randomUUID() }));
  store.replace(owner, { ...state, memos, marks: { [targetId]: { bookmark: true } } });
  assert.equal(readDirectionOwnerState(store).memos.length, count);
  preserves(store, () => applyDirectionAction(store, request('memo_add', 1, { text }), context), rejected('LIMIT', 413));
});
