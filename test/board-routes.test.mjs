import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { parseBoardRoute, formatBoardRoute } from '../src/board-routes.mjs';
import { createLookup, deleteLookup, resolveLookup } from '../src/lookup-store.mjs';
import { createProject, tombstoneProject } from '../src/project-registry.mjs';
import { appendReportRevision } from '../src/report-versions.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers/temp.mjs';

const projectId = 'prj_11111111-2222-4333-8444-555555555555';
const reportId = 'bbbbbbbb-2222-4333-8444-555555555555';
const pinId = 'cccccccc-2222-4333-8444-555555555555';
const decisionRef = 'dddddddd-2222-4333-8444-555555555555';
const lookupId = '0123ABCJKXYZ';
const project = `/p/${projectId}`;
const report = `${project}/r/${reportId}/v/12`;

test('canonical HTTP and file hash links round-trip only opaque target fields', () => {
  for (const [path, route] of [
    [project, { kind: 'project', projectId }],
    [report, { kind: 'report', projectId, reportId, rev: 12 }],
    [`${report}/pin/${pinId}`, { kind: 'report', projectId, reportId, rev: 12, pinId }],
    [`/pin/${pinId}`, { kind: 'pin', pinId }],
    [`/decision/${decisionRef}`, { kind: 'decision', decisionRef }],
    [`${project}/decision/${decisionRef}`, { kind: 'decision', projectId, decisionRef }],
    [`/l/${lookupId}`, { kind: 'lookup', lookupId }],
    ['/office', { kind: 'office' }],
  ]) {
    for (const input of [path, `#${path}`, `/#${path}`]) assert.deepEqual(parseBoardRoute(input), route);
    assert.equal(formatBoardRoute(route), path);
    assert.deepEqual(parseBoardRoute(formatBoardRoute(route, { hash: true })), route);
  }
  assert.deepEqual(parseBoardRoute('#office'), { kind: 'office' });
});

test('untrusted URLs never normalize traversal or echo private names, paths, tokens or invalid IDs', () => {
  for (const value of [
    null, {}, ['#office'], '/p/Private', '/p/my-project', '/p/C:\\Private', `/p/${reportId}`,
    `/p/../${projectId}`, `/p/%2e%2E/${projectId}`, `/p/%252e%252e/${projectId}`, `/p/%2F${projectId}`,
    `/p/${projectId}/../office`, `${project}?token=private`, `${project}#private`, `/#${report}?secret`,
    `/#${report}#office`, `${report}/`, `${report}\n`, `${project}/r/slug/v/1`, `/decision/private-slug`,
    `/pin/${pinId}/private`, `/decision/${decisionRef}?token`, 'file:///C:/Private', `https://host${project}`,
    '//office', '/l/1234567890IO', '/l/ABCDEFGHIJKL', '/l/abcdefghijkl', '/l/1234567890U0',
    '/l/12345678901', '/l/1234567890123', `/l/${lookupId}/secret`, `${project}/decision/../../private`,
    ...['0', '01', '-1', '1.1', '1e2', '9007199254740992'].map(rev => `${project}/r/${reportId}/v/${rev}`),
  ]) assert.equal(parseBoardRoute(value), null);
});

test('formatting refuses path injection, type coercion and extra metadata with a fixed error', () => {
  for (const route of [
    { kind: 'project', projectId: 'Private' }, { kind: 'pin', pinId: [pinId] },
    { kind: 'report', projectId, reportId, rev: '1' }, { kind: 'decision', decisionRef: '../private' },
    { kind: 'lookup', lookupId: 'private' }, { kind: 'office', token: 'secret' },
    { kind: 'project', projectId, name: 'Private' }, { kind: 'private' }, null,
  ]) assert.throws(() => formatBoardRoute(route), { code: 'BAD_ROUTE', message: 'BAD_ROUTE' });
});

const at = Date.UTC(2026, 0, 1);
const expiresAt = at + 60_000;
const access = { authorized: true, canRead: () => true, at };
const denied = { status: 403, code: 'UNAUTHORIZED' };
function setup(t) {
  const store = openStore(tempDir(t, 'lookup-').dir);
  const created = createProject(store, {
    name: 'Private name', ownerSessionId: 'lead', expectedRevision: 0, requestId: randomUUID(),
  });
  const path = `/p/${created.projectId}`;
  const issued = createLookup(store, { path, expiresAt }, at);
  return { store, path, id: issued.lookupId, pid: created.projectId };
}

test('a 12-character mobile ID resolves to the original canonical URL after restart, with no metadata', t => {
  const { store, path, id } = setup(t);
  assert.match(id, /^[0-9A-HJKMNP-TV-Z]{12}$/);
  const link = formatBoardRoute({ kind: 'lookup', lookupId: id });
  const result = resolveLookup(openStore(store.root), parseBoardRoute(link).lookupId, access);
  assert.deepEqual(result, { status: 200, path });
});

test('pre-auth failures are uniform and never consult storage, clock, target scope or reachability', t => {
  const { store, id } = setup(t);
  const unreadable = { ...store, readText: () => assert.fail('pre-auth disk access') };
  for (const key of [id, '000000000000', '../private', null]) {
    assert.deepEqual(resolveLookup(unreadable, key), denied);
    assert.deepEqual(resolveLookup(unreadable, key, {
      authorized: 'yes', at: expiresAt, reachable: false, canRead: () => assert.fail('scope reached'),
    }), denied);
  }
  assert.deepEqual(resolveLookup(store, id, { ...access, canRead: () => false }), denied);
  assert.deepEqual(resolveLookup(store, id, { ...access, canRead: async () => true }), denied);
});

test('expiry is exclusive and an unreachable desktop and unknown ID have distinct authenticated outcomes', t => {
  const { store, path, id } = setup(t);
  assert.deepEqual(resolveLookup(store, id, { ...access, at: expiresAt - 1 }), { status: 200, path });
  assert.deepEqual(resolveLookup(store, id, { ...access, at: expiresAt }), { status: 410, code: 'EXPIRED' });
  assert.deepEqual(resolveLookup(store, id, { ...access, reachable: false }), { status: 503, code: 'LOOPBACK_UNREACHABLE' });
  for (const key of [id === lookupId ? '000000000000' : lookupId, '../secret']) {
    assert.deepEqual(resolveLookup(store, key, access), { status: 404, code: 'NOT_FOUND' });
  }
});

test('explicit deletion and project tombstones invalidate lookups without disclosing targets', t => {
  const { store, path, id, pid } = setup(t);
  const other = createLookup(store, { path, expiresAt }, at);
  deleteLookup(store, id, at);
  assert.deepEqual(resolveLookup(store, id, access), { status: 410, code: 'DELETED' });
  assert.deepEqual(resolveLookup(store, id), denied);
  tombstoneProject(store, { projectId: pid, expectedRevision: 1, requestId: randomUUID() });
  assert.deepEqual(resolveLookup(store, other.lookupId, access), { status: 410, code: 'DELETED' });
});

test('a lookup keeps its historical URL but cannot authorize writes to a superseded report', t => {
  const { store, pid, path } = setup(t);
  const source = { projectId: pid, sourceSessionId: 'lead', incarnationId: randomUUID(), sourceReportId: 'daily' };
  const first = appendReportRevision(store, { ...source, expectedRev: 0, payload: { title: 'A' } }, at);
  const original = `${path}/r/${first.reportId}/v/1`;
  const { lookupId: id } = createLookup(store, { path: original, expiresAt }, at);
  appendReportRevision(store, { ...source, expectedRev: 1, payload: { title: 'B' } }, at + 1);
  assert.deepEqual(resolveLookup(store, id, { ...access, at: at + 2 }), { status: 200, path: original });
  assert.deepEqual(resolveLookup(store, id, { ...access, at: at + 2, forWrite: true }), { status: 409, code: 'STALE' });
});

test('issuance rejects private URLs, aliases, lookup chains and invalid expiry', t => {
  const { store, path, id } = setup(t);
  for (const target of [`${path}?token=secret`, `#${path}`, `/l/${id}`, '/p/my-project']) {
    assert.throws(() => createLookup(store, { path: target, expiresAt }, at), { code: 'BAD_ROUTE' });
  }
  assert.throws(() => createLookup(store, { path, expiresAt: at }, at), { code: 'BAD_EXPIRY' });
});
