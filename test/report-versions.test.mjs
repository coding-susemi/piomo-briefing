import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { utimesSync } from 'node:fs';
import { join } from 'node:path';
import { gcAssets } from '../src/assets.mjs';
import { UUID, withBoardLock } from '../src/board-ledger.mjs';
import { createProject, tombstoneProject } from '../src/project-registry.mjs';
import {
  appendReportRevision, readReportHead, readReportRevision, reportAssetRefs,
} from '../src/report-versions.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers/temp.mjs';

const start = Date.UTC(2026, 0, 1);
const later = start + 31 * 86_400_000;
const before = { title: 'Before', images: [{ sha: 'a'.repeat(64), ext: 'png' }] };
const after = { title: 'After', images: [{ sha: 'b'.repeat(64), ext: 'webp' }] };
const firstName = `${before.images[0].sha}.png`;
const secondName = `${after.images[0].sha}.webp`;
const project = expectedRevision => ({ requestId: randomUUID(), expectedRevision, name: 'Private', ownerSessionId: 'lead' });

function setup(t) {
  const store = openStore(tempDir(t, 'versions-').dir);
  const { projectId } = createProject(store, project(0));
  const source = { projectId, sourceSessionId: 'lead', sourceReportId: 'status', incarnationId: randomUUID() };
  const write = (expectedRev, payload, at = start) => appendReportRevision(store, { ...source, expectedRev, payload }, at);
  return { store, source, write };
}

test('a reordered payload at a later publication time reuses the same revision and timestamp', t => {
  const { write, store, source } = setup(t);
  const first = write(0, before);
  const replay = write(1, { images: [{ ext: 'png', sha: 'a'.repeat(64) }], title: 'Before' }, later);
  assert.match(first.reportId, UUID);
  assert.deepEqual([replay.reportId, replay.rev, replay.at], [first.reportId, 1, start]);
  assert.equal(readReportHead(openStore(store.root), source).rev, 1);
});

test('a changed report preserves v1 byte for byte after the session snapshot is replaced and ages out', t => {
  const { store, write } = setup(t);
  store.replace('sessions/lead/reports.json', [before]);
  const { reportId } = write(0, before);
  const file = `board-v1/reports/${reportId}/rev-000001.json`;
  const bytes = store.readText(file);
  const second = write(1, after, later);
  store.replace('sessions/lead/reports.json', []);
  const old = readReportRevision(openStore(store.root), { reportId, rev: 1 });
  assert.deepEqual([second.reportId, second.rev, second.at], [reportId, 2, later]);
  assert.deepEqual([old.payload, old.latestRev, old.readOnly], [before, 2, true]);
  assert.equal(store.readText(file), bytes);
  assert.deepEqual(readReportRevision(store, { reportId, rev: 2 }).payload, after);
  assert.throws(() => readReportRevision(store, { reportId, rev: 3 }), { code: 'NOT_FOUND', status: 404 });
});

test('historical and current image names survive GC, but private text cannot grant asset access', t => {
  const { store, write } = setup(t);
  const orphan = `${'d'.repeat(64)}.jpg`;
  for (const name of [firstName, secondName, orphan]) {
    store.writeNew(`assets/${name}`, 'image');
    utimesSync(join(store.root, 'assets', name), new Date(start), new Date(start));
  }
  write(0, { ...before, summary: `assets/${'c'.repeat(64)}.jpg` });
  write(1, after);
  store.replace('sessions/lead/reports.json', []);
  assert.deepEqual(reportAssetRefs(store), new Set([firstName, secondName]));
  assert.deepEqual(gcAssets(store.root, later).removed, [orphan]);
  assert.equal(store.readText(`assets/${firstName}`), 'image');
});

test('each source tuple component separates histories and a foreign project cannot read the report', t => {
  const { store, source, write } = setup(t);
  const other = createProject(store, project(1)).projectId;
  const { reportId } = write(0, before);
  const ids = new Set([reportId]);
  for (const change of [{ sourceSessionId: 'other' }, { sourceReportId: 'other' },
    { incarnationId: randomUUID() }, { projectId: other }]) {
    const input = { ...source, ...change, payload: before, expectedRev: 0 };
    ids.add(appendReportRevision(store, input, start).reportId);
  }
  assert.equal(ids.size, 5);
  assert.throws(() => readReportRevision(store, { reportId, rev: 1, projectId: other }), { status: 404 });
});

test('CAS rejects stale writes even with a newer clock, and competing writers cannot enter the lock', t => {
  const { store, source, write } = setup(t);
  write(0, before);
  write(1, after);
  assert.throws(() => write(1, before, later), { status: 409, code: 'STALE' });
  withBoardLock(store, () => {
    assert.throws(() => write(2, before), { status: 429, code: 'BUSY' });
    assert.equal(readReportHead(store, source).rev, 2);
  });
});

test('a corrupt head cannot be reset, read, or used for asset authorization', t => {
  const { store, write } = setup(t);
  const { reportId } = write(0, before);
  const file = `board-v1/reports/${reportId}/head.json`;
  const valid = store.readRecord(file);
  for (const corrupt of ['{', {}, { ...valid, rev: 2 }, { ...valid, reportId: randomUUID() }]) {
    store.replace(file, corrupt);
    assert.throws(() => write(1, after), { code: 'IO_ERROR' });
    assert.throws(() => readReportRevision(store, { reportId, rev: 1 }), { code: 'IO_ERROR' });
    assert.throws(() => reportAssetRefs(store), { code: 'IO_ERROR' });
  }
});

test('an occupied next slot is never overwritten or silently skipped', t => {
  const { store, write } = setup(t);
  const { reportId } = write(0, before);
  const file = `board-v1/reports/${reportId}/rev-000002.json`;
  store.writeNew(file, 'occupied');
  assert.throws(() => write(1, after), { code: 'IO_ERROR' });
  assert.equal(store.readText(file), 'occupied');
  assert.equal(store.readText(`board-v1/reports/${reportId}/rev-000003.json`), null);
});

test('a missing head on a bound report cannot reset v2 to v1', t => {
  const { store, source, write } = setup(t);
  write(0, before);
  write(1, after);
  const missing = { ...store, readText: (rel, limits) => rel.endsWith('/head.json') ? null : store.readText(rel, limits) };
  const reset = { ...source, expectedRev: 0, payload: before };
  assert.throws(() => appendReportRevision(missing, reset, later), { code: 'IO_ERROR' });
  assert.equal(readReportHead(store, source).rev, 2);
});

test('a failed first binding never publishes an orphan or prevents a clean first write', t => {
  const { store, source, write } = setup(t);
  const interrupted = { ...store, replace(rel, text) {
    if (rel.startsWith('board-v1/report-bindings/')) throw new Error('interrupted binding');
    store.replace(rel, text);
  } };
  const request = { ...source, expectedRev: 0, payload: before };
  assert.throws(() => appendReportRevision(interrupted, request, start), { code: 'IO_ERROR' });
  assert.equal(readReportHead(store, source), null);
  assert.equal(write(0, after).rev, 1);
  assert.deepEqual(reportAssetRefs(store), new Set([secondName]));
});

test('a failed head rename leaves the prior revision visible and only the exact staged payload can resume', t => {
  const { store, source, write } = setup(t);
  const { reportId } = write(0, before);
  const interrupted = { ...store, replace(rel, text) {
    if (rel.endsWith('/head.json')) throw new Error('interrupted rename');
    store.replace(rel, text);
  } };
  const request = { ...source, expectedRev: 1, payload: after };
  assert.throws(() => appendReportRevision(interrupted, request, start), { code: 'IO_ERROR' });
  assert.throws(() => readReportRevision(store, { reportId, rev: 2 }), { code: 'NOT_FOUND' });
  assert.deepEqual(reportAssetRefs(store), new Set([firstName]));
  assert.throws(() => write(1, { title: 'Other' }), { code: 'IO_ERROR' });
  const resumed = write(1, after, later);
  assert.deepEqual([resumed.rev, resumed.at, resumed.payload], [2, start, after]);
});

test('an altered historical revision fails integrity checks rather than falling forward to latest', t => {
  const { store, write } = setup(t);
  const { reportId } = write(0, before);
  write(1, after);
  const file = `board-v1/reports/${reportId}/rev-000001.json`;
  store.replace(file, { ...store.readRecord(file), payload: after });
  assert.throws(() => readReportRevision(store, { reportId, rev: 1 }), { code: 'IO_ERROR' });
  assert.throws(() => reportAssetRefs(store), { code: 'IO_ERROR' });
});

test('deleted projects no longer grant historical image access or accept writes', t => {
  const { store, source, write } = setup(t);
  write(0, before);
  tombstoneProject(store, { requestId: randomUUID(), projectId: source.projectId, expectedRevision: 1 });
  assert.deepEqual(reportAssetRefs(store), new Set());
  assert.throws(() => write(1, after), { code: 'DELETED', status: 410 });
});

test('malformed source, opaque IDs and revision numbers fail before any append', t => {
  const { store, source } = setup(t);
  for (const field of ['projectId', 'sourceSessionId', 'sourceReportId', 'incarnationId', 'reportId']) {
    const request = { ...source, [field]: '../secret', payload: before, expectedRev: 0 };
    assert.throws(() => appendReportRevision(store, request, start), { code: 'BAD_ID' });
  }
  for (const rev of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => readReportRevision(store, { reportId: randomUUID(), rev }), { code: 'BAD_REVISION' });
  }
  assert.throws(() => readReportRevision(store, { reportId: '../secret', rev: 1 }), { code: 'BAD_ID' });
  assert.equal(readReportHead(store, source), null);
});
