import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { openStore } from '../src/store.mjs';
import { createProject } from '../src/project-registry.mjs';
import { bindAssignee } from '../src/assignee-registry.mjs';
import { gcAssets, ingestImageBytes } from '../src/assets.mjs';
import { acceptFeedback, readFeedback, applyFeedbackAction, feedbackAttachment } from '../src/feedback-store.mjs';
import { tempDir } from './helpers/temp.mjs';

const fixture = '84fecfda2b6702dc6015b4307ae048524399b4d6493664f11ecc3fc124a7ce37.png';
const imageBytes = fs.readFileSync(new URL(`./fixtures/board-assets/${fixture}`, import.meta.url));
const now = Date.UTC(2026, 10, 1);
const day = 86_400_000;
const pin = () => ({ pinId: randomUUID(), text: '📝'.repeat(1000), x: 0, y: 1 });

function rig(t) {
  const { dir } = tempDir(t, 'feedback-store-');
  const store = openStore(dir);
  const sessionId = 'lead';
  const incarnationId = randomUUID();
  const { projectId } = createProject(store, { requestId: randomUUID(), expectedRevision: 0, name: 'A', ownerSessionId: sessionId });
  store.replace('sessions/lead/meta.json', { projectId, sessionId, incarnationId, hostPid: process.pid, answerKinds: ['feedback'] });
  bindAssignee(store, { requestId: randomUUID(), expectedRevision: 1, projectId, assigneeSessionId: sessionId, incarnationId });
  const feedbackId = randomUUID();
  const request = { projectId, feedbackId, imageBytes, redactionReviewed: true, redactionBoxes: [], pins: [pin(), pin(), pin()] };
  const read = () => readFeedback(store, feedbackId);
  const act = (action, expectedRevision) => applyFeedbackAction(store,
    { projectId, feedbackId, pinId: request.pins[0].pinId, action, expectedRevision }, now + expectedRevision);
  return { dir, store, request, read, act, file: join(dir, 'board-v1/assets', fixture) };
}

function ancillary(type) {
  const chunk = Buffer.alloc(15);
  chunk.writeUInt32BE(3);
  chunk.write(type, 4, 'latin1');
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 11)), 11);
  return Buffer.concat([imageBytes.subarray(0, 33), chunk, imageBytes.subarray(33)]);
}

test('private PNG rejects metadata, malformed framing and invalid dimensions without materializing a file', t => {
  const { dir } = tempDir(t, 'feedback-png-');
  const wide = Buffer.from(imageBytes);
  wide.writeUInt32BE(8193, 16);
  wide.writeUInt32BE(crc32(wide.subarray(12, 29)), 29);
  const corrupt = Buffer.from(imageBytes);
  corrupt[44] ^= 1;
  for (const bytes of [
    ...['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME', 'acTL'].map(ancillary),
    wide, corrupt, imageBytes.subarray(0, -1), Buffer.concat([imageBytes, Buffer.of(0)]),
    Buffer.from('<svg/>'), Buffer.alloc(8 * 1024 * 1024 + 1),
  ]) assert.ok(ingestImageBytes(dir, bytes).error);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('invalid batches and missing redaction review never create intake or an orphaned image', t => {
  const { dir, store, request } = rig(t);
  const bad = [[], [...request.pins, pin()], [pin(), request.pins[0], request.pins[0]],
    ...[{ text: '' }, { text: '📝'.repeat(1001) }, { x: NaN }, { y: 1.01 }, { x: -0.01 }, { pinId: 'x' }]
      .map(fields => [pin(), { ...pin(), ...fields }])];
  for (const fields of [...bad.map(pins => ({ pins })), { redactionReviewed: false }, { redactionReviewed: undefined },
    { redactionBoxes: undefined }, { redactionBoxes: [{ x: 1, y: 0, w: 1, h: 1 }] }]) {
    assert.throws(() => acceptFeedback(store, { ...request, ...fields }, now), { status: 400 });
  }
  assert.deepEqual(fs.readdirSync(join(dir, 'board-v1')), ['registry.json']);
});

test('replay is idempotent; altered payload for a pin key conflicts without replacing the private original', t => {
  const { dir, store, request, read, file } = rig(t);
  const input = { ...request, redactionBoxes: [{ x: 0, y: 0, w: 0.5, h: 1 }] };
  assert.equal(acceptFeedback(store, input, now).status, 202);
  const original = read();
  assert.deepEqual(fs.readFileSync(file), imageBytes);
  assert.equal(fs.existsSync(join(dir, 'assets')), false);
  assert.equal(acceptFeedback(store, input, now + 10).duplicate, true);
  input.pins[1].text = 'changed';
  assert.throws(() => acceptFeedback(store, input, now + 20), { code: 'REQUEST_ID_CONFLICT', status: 409 });
  assert.deepEqual(read(), original);
});

test('CAS rejects a stale reopen and preserves both siblings, while confirmation belongs only to its round', t => {
  const { store, request, read, act } = rig(t);
  acceptFeedback(store, request, now);
  const siblings = read().pins.slice(1);
  assert.throws(() => act('resolve', 1), { code: 'BAD_TRANSITION' });
  act('in_progress', 1);
  act('review_requested', 2);
  act('resolve', 3);
  assert.deepEqual(read().pins.map(p => p.status), ['resolved', 'queued', 'queued']);
  act('confirm_resolved', 4);
  assert.equal(read().pins[0].humanConfirmedAt, now + 4);
  act('reopen', 5);
  assert.throws(() => act('reopen', 5), { code: 'STALE', status: 409 });
  const { pins } = read();
  assert.deepEqual([pins[0].reopenSeq, pins[0].humanConfirmedAt, pins[0].status], [1, null, 'queued']);
  assert.deepEqual(pins.slice(1), siblings);
});

test('a pin detaches when any captured image identity or geometry condition changes', t => {
  const { store, request, read } = rig(t);
  acceptFeedback(store, { ...request, rev: 1, buildId: 'v1' }, now);
  const { image } = read();
  assert.equal(feedbackAttachment(image, structuredClone(image)), 'attached');
  for (const change of [{ sha256: '1'.repeat(64) }, { w: image.w + 1 }, { h: image.h + 1 },
    { crop: { x: 0, y: 0, w: 1, h: 0.5 } }, { rotation: 90 }, { buildId: 'v2' }, { rev: 2 }]) {
    assert.equal(feedbackAttachment(image, { ...image, ...change }), 'detached');
  }
});

test('old private asset remains linked, then survives until exactly 24h after expiry, not 24h after upload', t => {
  const { store, request, dir, file } = rig(t);
  const expiresAt = now + 10 * day;
  acceptFeedback(store, { ...request, expiresAt }, now);
  for (const at of [expiresAt - 1, expiresAt + day - 1]) assert.deepEqual(gcAssets(dir, at).removed, []);
  assert.deepEqual(gcAssets(dir, expiresAt + day).removed, [fixture]);
  assert.equal(fs.existsSync(file), false);
});

test('revision and delivery references independently keep a deleted feedback image alive', t => {
  const { store, request, dir, act } = rig(t);
  acceptFeedback(store, request, now);
  act('delete', 1);
  const report = { images: [{ sha: fixture.slice(0, -4), ext: 'png' }] };
  store.replace('board-v1/reports/old/rev-000001.json', report);
  const at = now + 4 * day;
  assert.deepEqual(gcAssets(dir, at).removed, []);
  store.replace('board-v1/deliveries/pending.json', { ...report, proven: false });
  store.replace('board-v1/reports/old/rev-000001.json', { ...report, deletedAt: now + day });
  assert.deepEqual(gcAssets(dir, at).removed, []);
  store.replace('board-v1/deliveries/pending.json', { ...report, proven: true });
  assert.deepEqual(gcAssets(dir, at).removed, [fixture]);
});

test('bad intake or a late stat error aborts both sweeps, including already staged public assets', t => {
  const { store, request, dir, file } = rig(t);
  acceptFeedback(store, { ...request, expiresAt: now + 1 }, now);
  const publicFile = join(dir, 'assets', fixture);
  store.replace(`assets/${fixture}`, imageBytes);
  fs.utimesSync(publicFile, new Date(now), new Date(now));
  const faulty = { ...fs, statSync(path) {
    if (path.startsWith(`${file}.gc-`)) throw Object.assign(new Error('fault'), { code: 'EIO' });
    return fs.statSync(path);
  } };
  assert.deepEqual(gcAssets(dir, now + 3 * day, { fs: faulty }), { skipped: 'unreadable', removed: [] });
  store.replace(`board-v1/intake/${request.feedbackId}/accepted.json`, '{');
  assert.deepEqual(gcAssets(dir, now + 3 * day), { skipped: 'unreadable', removed: [] });
  for (const path of [file, publicFile]) assert.deepEqual(fs.readFileSync(path), imageBytes);
});

test('an intake directory that disappears between listing and traversal is an incomplete snapshot, not an orphan', t => {
  const { dir, file, request, store } = rig(t);
  acceptFeedback(store, request, now);
  const faulty = { ...fs, readdirSync(path, options) {
    if (path.endsWith(request.feedbackId)) throw Object.assign(new Error('rename race'), { code: 'ENOENT' });
    return fs.readdirSync(path, options);
  } };
  assert.deepEqual(gcAssets(dir, now + 2 * day, { fs: faulty }), { removed: [], skipped: 'unreadable' });
  assert.deepEqual(fs.readFileSync(file), imageBytes);
});
