import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readNotification, recordBoardEvent } from '../src/board-events.mjs';
import { resolveLookup } from '../src/lookup-store.mjs';
import { createNotificationOutbox } from '../src/notification-outbox.mjs';
import { createProject } from '../src/project-registry.mjs';
import { containsSensitive, matchSensitiveKinds, redactText } from '../src/redact-patterns.mjs';
import { appendReportRevision } from '../src/report-versions.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers/temp.mjs';

const flags = 'board-v1/flags.json';
const at = Date.UTC(2026, 0, 1);
const access = { authorized: true, canRead: () => true, at };
const generic = '확인할 보고서가 있습니다';

function fixture(t, payload = { title: 'fix ready' }) {
  const store = openStore(tempDir(t, 'notifications-').dir);
  store.replace(flags, { notifications: true });
  const project = { name: 'Internal', ownerSessionId: 'owner', requestId: randomUUID(), expectedRevision: 0 };
  const { projectId } = createProject(store, project);
  const source = { projectId, sourceSessionId: 'owner', sourceReportId: 'daily', incarnationId: randomUUID() };
  const { reportId } = appendReportRevision(store, { ...source, expectedRev: 0, payload }, at);
  const path = `/p/${projectId}/r/${reportId}/v/1`;
  const event = { eventId: 'fix', kind: 'fix-ready', projectId, rev: 1, path, summary: '수정\n완료' };
  const sent = [];
  const meta = { errors: { other: { message: 'keep', at: at - 1 } } };
  const clock = { at };
  const status = { role: 'owner', port: 47403, url: 'http://127.0.0.1:47403/' };
  const deps = {
    store, now: () => clock.at, getMeta: () => meta, host: { status: () => status },
    canRead: route => route.projectId === projectId,
    probeRoute: async link => ({ status: 200, path: new URL(link).pathname }),
    transport: async body => ({ id: `receipt-${sent.push(body)}`, read: true, emoji: '✅', approved: true }),
  };
  const add = overrides => recordBoardEvent(store, { ...event, ...overrides }, clock.at);
  return { store, sent, clock, deps, event, add, meta, status, source };
}

test('fix-ready survives restart and publishes a single exact route with a pre-click lookup and durable receipt', async t => {
  const { store, event, add, sent, deps, status } = fixture(t, { title: 'fix ready 12:30:20', at });
  const server = createServer((req, res) => {
    if (req.url === event.path) res.setHeader('X-Board-Route', event.path);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  status.port = server.address().port;
  assert.notEqual(status.port, 47319);
  status.url = `http://127.0.0.1:${status.port}/`;
  add();
  assert.equal(readNotification(store, event).publicationIntent, true);
  const restarted = createNotificationOutbox({ ...deps, store: openStore(store.root), probeRoute: undefined });
  await restarted.flush();
  assert.equal(add().duplicate, true);
  await restarted.flush();
  const link = status.url.slice(0, -1) + event.path;
  const id = sent[0].lookupId;
  assert.match(id, /^[0-9A-HJKMNP-TV-Z]{12}$/);
  assert.deepEqual(sent, [{ text: `수정 완료 <${link}> 조회 ID: ${id}`, link, lookupId: id }]);
  assert.deepEqual(resolveLookup(store, id, access), { status: 200, path: event.path });
  assert.equal(readNotification(store, event).receiptId, 'receipt-1');
  assert.throws(() => add({ summary: 'changed' }), { code: 'EVENT_CONFLICT' });
});

test('periodic flush waits for quiet and collapses three ticks only within a project and channel', async t => {
  const { add, deps, clock, sent, store } = fixture(t);
  const other = createProject(store, { name: 'Other', ownerSessionId: 'owner', requestId: randomUUID(), expectedRevision: 1 });
  let tick;
  deps.timers = {
    setInterval(fn, delay) { tick = async () => { clock.at += delay; await fn(); }; return 1; },
    clearInterval() { tick = null; },
  };
  deps.canRead = () => true;
  const outbox = createNotificationOutbox(deps);
  outbox.start();
  t.after(outbox.dispose);
  add({ kind: 'progress', summary: 'other', projectId: other.projectId, path: `/p/${other.projectId}`, eventId: 'other' });
  add({ kind: 'progress', summary: 'side', channel: 'side' });
  for (const summary of ['one', 'two', 'three']) {
    add({ kind: 'progress', eventId: summary, summary });
    await tick();
  }
  assert.deepEqual(sent, []);
  clock.at += 5_000;
  await tick();
  assert.deepEqual(sent.map(body => body.text.split(' ')[0]).sort(), ['other', 'side', 'three']);
});

test('decision, blocker, review, reopen and retraction never coalesce or accept emoji as approval', async t => {
  const { add, sent, deps, store } = fixture(t);
  const decision = store.allocDecisionId({ question: 'approve?' });
  const kinds = ['decision', 'blocker', 'review_requested', 'reopen', 'retraction'];
  const expected = kinds.flatMap(kind => [1, 2].map(n => ({ kind, summary: `${kind}-${n}` })));
  for (const item of expected) add({ eventId: item.summary, ...item });
  await createNotificationOutbox(deps).flush();
  assert.deepEqual(sent.map(body => body.text.split(' ')[0]), expected.map(item => item.summary));
  assert.deepEqual(store.readSnapshot().answers, []);
  assert.deepEqual(store.readSnapshot().decisions, [{ id: decision, question: 'approve?' }]);
});

test('a concurrent scan cannot double-send or lose a new intent appended during dispatch', async t => {
  const { add, deps, sent } = fixture(t);
  add();
  const other = createNotificationOutbox(deps);
  const first = createNotificationOutbox({ ...deps, transport: async body => {
    add({ eventId: 'later', summary: 'second' });
    await other.flush();
    return deps.transport(body);
  } });
  await first.flush();
  await other.flush();
  assert.deepEqual(sent.map(body => body.text.split(' ')[0]), ['수정', 'second']);
});

test('a failed release does not strand the next scan behind its still-live process', async t => {
  const { add, deps, store, sent } = fixture(t);
  add();
  const failing = { ...store, replace(file, value) {
    if (file.endsWith('pending.json') && JSON.parse(value).owner === null) throw new Error('disk full');
    store.replace(file, value);
  } };
  await assert.rejects(createNotificationOutbox({ ...deps, store: failing }).flush(), { code: 'IO_ERROR' });
  add({ eventId: 'second', summary: 'next' });
  await createNotificationOutbox(deps).flush();
  assert.deepEqual(sent.map(body => body.text.split(' ')[0]), ['수정', 'next']);
});

test('secret, PII, path and token classes redact entire inputs without changing ordinary text', () => {
  for (const sample of [
    'api_key="short"', 'Bearer example-12345', 'eyJabcdef.eyJabcdef.abcdefgh',
    'Bearer eyJhbGciOi...', 'Bearer tok_1234567890', 'Authorization: Bearer secretwordhere',
    'Basic dXNlcjpwYXNz', 'Authorization: Basic secretwordhere', 'Bot MTU5...', 'Authorization: Bot mytoken12345',
    'Bot abcD1234.abc123.ABCDefghijklmnop', '2001:db8::abcd', 'fe80::', '::1', '2001:db8:0:1:2:3:4:5',
    'AKIA1234567890ABCDEF', 'AIza1234567890abcdef', 'github_pat_1234567890abcdef',
    'sk-proj-1234567890abcdef', 'sk-ant-1234567890abcdef', 'xoxb-1234567890abcdef',
    'https://discord.com/api/webhooks/123456/abcd', 'MTA1234567890abcdefABC.yzabcd.1234567890abcdefABCDEF',
    '-----BEGIN RSA PRIVATE KEY-----\nSECRET\n-----END RSA PRIVATE KEY-----',
    'a+b@example.org', '+1 (415) 555-0123', '010-1234-5678', 'C:\\Users\\Jane Doe\\data.txt',
    '/home/jane/data', '\\\\host\\share', '?token=private', '192.168.0.2', 'http://[::1]',
    'https://board.internal', 'postgres://guest:private@db.example.com', 'ｓｋ-\u200b1234567890abcdef',
  ]) {
    assert.equal(containsSensitive(sample), true, sample);
    assert.notDeepEqual(matchSensitiveKinds(sample), [], sample);
    assert.equal(redactText(sample), '[REDACTED]', sample);
  }
  assert.equal(redactText('배포 42% (3/7)'), '배포 42% (3/7)');
  assert.deepEqual(matchSensitiveKinds('ready'), []);
});

test('relative paths stay private while ordinary bot and namespace messages keep actionable links', async t => {
  const { add, sent, deps, event } = fixture(t);
  const paths = ['~/private/file.txt', '~\\private\\file.txt', '../private/file.txt', './private/file.txt'];
  const clean = ['Bot started', 'std::vector', 'Bot disconnected', 'Bot configuration', 'Basic configuration', 'Bearer certificate'];
  for (const phrase of clean) assert.deepEqual(matchSensitiveKinds(phrase), [], phrase);
  [...paths.map(path => `see ${path}`), ...clean].forEach((summary, i) => add({ eventId: `sample-${i}`, summary }));
  await createNotificationOutbox(deps).flush();
  assert.deepEqual(sent.slice(0, paths.length), paths.map(() => ({ text: generic })));
  const actionable = sent.slice(paths.length);
  assert.deepEqual(actionable.map(body => body.text.split(' <')[0]), clean);
  for (const body of actionable) assert.equal(new URL(body.link).pathname, event.path);
  for (const body of actionable) assert.equal(resolveLookup(deps.store, body.lookupId, access).path, event.path);
});

test('a sensitive duplicate removes the previous lookup before retry', async t => {
  const { add, store, deps, clock, sent, event } = fixture(t);
  add();
  await createNotificationOutbox({ ...deps, transport: async () => { throw new Error('offline'); } }).flush();
  assert.match(readNotification(store, event).lookupId, /^[0-9A-Z]{12}$/);
  add({ notes: 'a@example.org' });
  assert.equal(readNotification(store, event).lookupId, undefined);
  clock.at += 5_000;
  await createNotificationOutbox(deps).flush();
  assert.deepEqual(sent, [{ text: generic }]);
});

test('sensitive metadata wins in either duplicate order and across coalesced progress ticks', async t => {
  for (const progress of [false, true]) for (const first of [false, true]) {
    const { add, sent, deps, clock } = fixture(t);
    const tick = { kind: progress ? 'progress' : 'fix-ready', summary: 'ready' };
    const secret = { notes: 'a@example.org' };
    add({ ...tick, ...(first && secret) });
    const result = add({ ...tick, ...(!first && secret), eventId: progress ? 'next' : 'fix' });
    assert.equal(result.duplicate, !progress);
    clock.at += 5_000;
    await createNotificationOutbox(deps).flush();
    assert.deepEqual(sent, [{ text: generic }]);
  }
});

test('a sensitive summary or source emits only the generic sentence, without a link, lookup or preview', async t => {
  for (const [summary, title] of [['42% /home/user/file', 'safe'], ['safe', 'user@example.org'], ['safe', 'see\n/tmp/data']]) {
    const { add, sent, deps } = fixture(t, { title });
    add({ summary, images: ['private'], pins: [1], buttons: ['approve'] });
    await createNotificationOutbox(deps).flush();
    assert.deepEqual(sent, [{ text: generic }]);
  }
});

test('invalid sources, file URLs, missing routes, redirects, bare 200, root and latest fallbacks send nothing', async t => {
  const { add, sent, deps, event, clock, status } = fixture(t);
  assert.throws(() => add({ path: 'file:///private.html' }), { code: 'BAD_ROUTE' });
  assert.throws(() => add({ path: `#${event.path}` }), { code: 'BAD_ROUTE' });
  add();
  for (const reply of [
    { status: 404, path: event.path }, { status: 200 }, { status: 200, path: '/' },
    { status: 200, path: event.path.replace('/v/1', '/v/2') }, { status: 200, path: event.path, redirected: true },
  ]) {
    await createNotificationOutbox({ ...deps, probeRoute: async () => reply }).flush();
    clock.at += 5_000;
  }
  await createNotificationOutbox({ ...deps, canRead: () => false }).flush();
  clock.at += 5_000;
  status.url = 'file:///private.html';
  await createNotificationOutbox(deps).flush();
  assert.deepEqual(sent, []);
});

test('only the failed event revision retries with its original key and lookup, preserving unrelated meta errors', async t => {
  const { store, add, deps, event, meta, clock, source } = fixture(t);
  appendReportRevision(store, { ...source, expectedRev: 1, payload: { title: 'newer' } }, at);
  add();
  add({ rev: 2, path: event.path.replace('/v/1', '/v/2') });
  add({ eventId: 'sibling' });
  const attempts = [];
  deps.transport = async (body, options) => {
    attempts.push([body.link, body.lookupId, options.idempotencyKey]);
    if (attempts.length === 1) throw new Error('secret details');
    return { id: 'ok' };
  };
  await createNotificationOutbox(deps).flush();
  assert.equal(attempts.length, 3);
  assert.doesNotMatch(meta.errors.notificationOutbox.message, /secret/);
  const worker = createNotificationOutbox({ ...deps, store: openStore(store.root) });
  await worker.flush();
  assert.equal(attempts.length, 3);
  clock.at += 5_000;
  await worker.flush();
  assert.equal(attempts.length, 4);
  assert.deepEqual(attempts[3], attempts[0]);
  assert.equal(readNotification(store, event).attempts, 2);
  assert.deepEqual(meta.errors, { other: { message: 'keep', at: at - 1 } });
});

test('default, disabled or malformed flags suppress every external call even with pending work', async t => {
  const { add, store, deps, sent } = fixture(t);
  add();
  const probes = [];
  const worker = createNotificationOutbox({ ...deps, probeRoute: link => probes.push(link) });
  for (const setting of [{}, { notifications: false }, '{']) {
    store.replace(flags, setting);
    add({ eventId: 'disabled' });
    await worker.flush();
  }
  assert.deepEqual(probes, []);
  assert.deepEqual(sent, []);
  store.replace(flags, { notifications: true });
  await createNotificationOutbox(deps).flush();
  assert.equal(sent.length, 1);
});
