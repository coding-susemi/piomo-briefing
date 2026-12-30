import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { createDirectionHubController } from '../src/direction-refresh.mjs';
import { createBoardServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers/temp.mjs';

const prefix = '/direction-hub/';
const key = 'a'.repeat(64);
const token = 'test-board-credential';
const memo = { action: 'memo_add', requestId: randomUUID(), targetId: `dh_${'b'.repeat(32)}`,
  expectedVersion: key, expectedRevision: 0, text: 'owner note' };

async function listen(t, options) {
  const board = createBoardServer({ portBase: 0, portCount: 1, getViewModel: () => ({ seq: 1 }), token, ...options });
  t.after(() => board.close());
  const { port } = await board.start();
  const origin = `http://127.0.0.1:${port}`;
  function send(path, { headers, body } = {}) {
    const method = body === undefined ? 'GET' : 'POST';
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers, signal: AbortSignal.timeout(5000) }, resolve);
      req.on('error', reject);
      req.end(body);
    }).then(async res => {
      const raw = await text(res);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['access-control-allow-origin'], undefined);
      return { status: res.statusCode, json: res.headers['content-type'].startsWith('application/json') ? JSON.parse(raw) : raw };
    });
  }
  const get = (path, headers) => send(prefix + path, { headers });
  const post = (body, headers, path = prefix + 'action') => send(path, {
    headers: { 'Sec-Fetch-Site': 'same-origin', Origin: origin, 'X-Board-Token': token, 'Content-Type': 'application/json', ...headers },
    body: Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { board, origin, get, post };
}

async function live(t) {
  const { dir, onDispose } = tempDir(t, 'direction-server-');
  const store = openStore(join(dir, 'board'));
  const doriStateDir = join(dir, 'queue');
  const now = 1_800_000_000_000;
  openStore(doriStateDir).replace('work-queue.json', {
    activeLanes: [{ key: 'current', title: 'Building' }],
    completedLanes: [{ key: 'past', title: '배달 완료', completedAt: now - 100 },
      { key: 'second', title: '배달 기록', completedAt: now - 200 }],
    pendingActions: [{ key: 'review', title: 'Review' }],
  });
  const directionHub = createDirectionHubController({
    store, doriStateDir, ownGeneration: 70, readInstalledGeneration: () => 70, now, pollMs: 0,
    onChanged: event => api.board.sendDirectionHubChanged?.({ ...event, text: memo.text, items: [memo], token }),
  });
  onDispose(() => directionHub.stop());
  const api = await listen(t, { directionHub });
  assert.equal((await directionHub.refreshNow()).ok, true);
  return { ...api, directionHub };
}

test('loopback and same-origin readers get a consistent live descriptor, inbox, tracks and detail', async t => {
  const { get } = await live(t);
  const latest = await get('latest.json');
  assert.equal(latest.status, 200);
  const d = latest.json;
  assert.deepEqual([d.schema, d.kind, d.id, d.gen, d.ownerRevision, d.hasItems], [1, 'latest', '', 70, 0, true]);
  assert.match(d.key, /^[0-9a-f]{64}$/);
  for (const site of ['same-origin', 'none']) assert.deepEqual(await get('latest.json', { 'Sec-Fetch-Site': site }), latest);
  const inbox = await get('inbox.json?tier=1');
  assert.equal(inbox.status, 200);
  assert.deepEqual(inbox.json.items.map(row => row.title), ['Review']);
  const [row] = inbox.json.items;
  const detail = await get(`detail/${row.id}.json?key=${d.key}`);
  assert.equal(detail.status, 200);
  assert.deepEqual([detail.json.kind, detail.json.id, detail.json.items], ['detail', row.id, [row]]);
  const tracks = await get('tracks.json');
  assert.equal(tracks.status, 200);
  assert.equal(tracks.json.items.some(track => track.title === 'Building'), true);
  for (const page of [inbox.json, detail.json, tracks.json]) {
    assert.deepEqual([page.schema, page.gen, page.key, page.page], [1, d.gen, d.key, 0]);
  }
});

test('archive uses boolean bookmark filtering, Korean search, date range and the requested snapshot', async t => {
  const { get, post } = await live(t);
  const { json: page } = await get('archive.json?page=0&limit=1');
  assert.equal(page.items.length, 1);
  const [row] = page.items;
  const mark = await post({ action: 'bookmark', targetId: row.id, requestId: randomUUID(),
    expectedRevision: 0, expectedVersion: row.version });
  assert.equal(mark.status, 200);
  const result = await get(`archive.json?dateRange=7d&bookmarked=1&q=${encodeURIComponent('배달')}`);
  assert.equal(result.status, 200);
  assert.deepEqual(result.json.items.map(item => item.id), [row.id]);
  assert.deepEqual((await get('archive.json?dateRange=older')).json.items, []);
  assert.deepEqual((await get('archive.json?q=absent')).json.items, []);
  assert.deepEqual(await get(`archive.json?key=${page.key}`), { status: 409, json: { ok: false, code: 'STALE' } });
});

test('memo_add persists and only a valid three-field change event reaches the SSE reader', async t => {
  const { get, post, origin, board } = await live(t);
  const { json: inbox } = await get('inbox.json?tier=1');
  const [row] = inbox.items;
  const stream = await fetch(origin + '/events', { signal: AbortSignal.timeout(5000) });
  assert.equal(stream.status, 200);
  const valid = { schema: 1, revision: 1, snapshotKey: key };
  for (const invalid of [{ schema: 2 }, { revision: -1 }, { revision: 1.5 }, { snapshotKey: token }, { snapshotKey: [key] }]) {
    board.sendDirectionHubChanged({ ...valid, ...invalid });
  }
  const result = await post({ ...memo, targetId: row.id, expectedVersion: row.version });
  assert.deepEqual([result.status, result.json.ok, result.json.revision], [200, true, 1]);
  const { json: latest } = await get('latest.json');
  let frames = '';
  for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
    frames += chunk;
    if (/event: direction_hub_changed\ndata: .*\n\n/.test(frames)) break;
  }
  assert.deepEqual(JSON.parse(frames.match(/event: direction_hub_changed\ndata: (.*)\n\n/)[1]),
    { schema: 1, revision: latest.publishSeq, snapshotKey: latest.key });
  assert.doesNotMatch(frames, /owner note|test-board-credential/);
  assert.deepEqual((await get('inbox.json?tier=2')).json.items.map(item => item.title), [memo.text]);
});

const refusal = (status, code) => ({ status, json: { ok: false, code } });

test('bad queries, paths, hosts and sites cannot reach direction data', async t => {
  let reads = 0;
  const read = () => { reads++; return { status: 200, json: { key } }; };
  const { get } = await listen(t, { directionHub: {
    getLatest: read, queryInbox: read, queryTracks: read, queryArchive: read, getDetail: read,
  } });
  for (const query of [
    'latest.json?x=1', `latest.json?key=${key}`, 'inbox.json?tier=4', 'inbox.json?filter=unknown',
    'inbox.json?tier=1&%74ier=2', 'inbox.json?limit=51', 'inbox.json?limit=0', 'inbox.json?page=-1',
    'tracks.json?page=1e2', 'tracks.json?limit=1.5', 'tracks.json?tier=all', 'tracks.json?key=no',
    `tracks.json?key=${key}&key=${key}`, 'archive.json?dateRange=1d', 'archive.json?bookmarked=true',
    'archive.json?category=no', `archive.json?q=${encodeURIComponent('😀'.repeat(101))}`,
    `detail/${memo.targetId}.json?page=0`, `detail/${memo.targetId}.json?key=`,
  ]) assert.deepEqual(await get(query), refusal(400, 'BAD_QUERY'), query);
  for (const path of ['detail/..%2Fowner.json', 'detail/dh_123.json', 'owner.json', 'data/latest.json']) {
    assert.equal((await get(path)).status, 404, path);
  }
  for (const headers of [{ Host: 'evil.test' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }]) {
    assert.equal((await get('latest.json', headers)).status, 403);
  }
  assert.equal(reads, 0);
  assert.equal((await get(`archive.json?key=${key}&q=${encodeURIComponent('😀'.repeat(100))}`)).status, 200);
});

test('denied project access and unavailable reads disclose neither project data nor OS errors', async t => {
  let allow = false;
  const directionHub = {
    getLatest: () => { throw new Error('ENOENT C:/private/owner.json'); },
    queryTracks: () => ({ status: 200, json: { items: [{ projectKey: 'private' }] } }),
    queryInbox: () => ({ status: 503, json: { code: 'EACCES', message: 'C:/private' } }),
    getDetail: () => refusal(404, 'NOT_FOUND'),
  };
  const { get } = await listen(t, { directionHub, canReadProject: id => allow && id === null });
  assert.deepEqual(await get('latest.json'), refusal(403, 'UNAUTHORIZED'));
  allow = true;
  assert.deepEqual(await get(`tracks.json?key=${key}&projectKey=private`), refusal(403, 'UNAUTHORIZED'));
  for (const path of ['latest.json', `inbox.json?key=${key}`]) {
    assert.deepEqual(await get(path), refusal(503, 'SOURCE_UNAVAILABLE'));
  }
  assert.deepEqual(await get(`detail/${memo.targetId}.json?key=${key}`), refusal(404, 'NOT_FOUND'));
});

test('direction actions reject bad headers, queries, duplicate keys, malformed data and oversized bodies before mutation', async t => {
  const writes = [];
  const { post } = await listen(t, { directionHub: { onAction: body => { writes.push(body); return { status: 200, json: { ok: true } }; } } });
  for (const [headers, status, code] of [
    [{ 'X-Board-Token': 'bad' }, 403, 'FORBIDDEN_TOKEN'], [{ Origin: 'https://evil.test' }, 403, 'FORBIDDEN_ORIGIN'],
    [{ 'Sec-Fetch-Site': 'cross-site' }, 403, 'FORBIDDEN_SITE'], [{ 'Sec-Fetch-Site': 'same-site' }, 403, 'FORBIDDEN_SITE'],
    [{ 'Content-Type': 'text/plain' }, 415, 'UNSUPPORTED_TYPE'],
  ]) assert.deepEqual(await post(memo, headers), refusal(status, code));
  assert.equal((await post(memo, { Host: 'evil.test' })).status, 403);
  assert.deepEqual(await post(memo, {}, prefix + 'action?x=1'), refusal(400, 'BAD_QUERY'));
  const raw = JSON.stringify(memo);
  assert.deepEqual(await post(`{"\\u0074ext":"other",${raw.slice(1)}`), refusal(400, 'DUPLICATE_KEY'));
  assert.deepEqual(await post(raw.padEnd(4097)), refusal(413, 'TOO_LARGE'));
  const invalidUtf8 = Buffer.from(raw);
  invalidUtf8[raw.indexOf(memo.text)] = 255;
  for (const body of [
    invalidUtf8, { extra: true }, { action: 'ack' }, { action: 'memo_complete', memoId: randomUUID() },
    { action: 'memo_remove', text: undefined, memoId: 'bad' }, { action: 'other', text: undefined },
    { requestId: 'bad' }, { targetId: [memo.targetId] }, { expectedVersion: 'bad' },
    { expectedRevision: -1 }, { expectedRevision: '0' }, { text: undefined }, { text: 1 },
  ]) assert.deepEqual(await post(Buffer.isBuffer(body) ? body : { ...memo, ...body }), refusal(400, 'BAD_REQUEST'));
  assert.deepEqual(writes, []);
  assert.deepEqual(await post(raw.padEnd(4096)), { status: 200, json: { ok: true } });
  assert.deepEqual(writes, [memo]);
});

test('direction writes require both token and callback, and cannot bypass a busy board writer', async t => {
  for (const options of [{ token: '', directionHub: { onAction: () => refusal(409, 'STALE') } }, { directionHub: {} }]) {
    assert.equal((await (await listen(t, options)).post(memo)).status, 405);
  }
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const { post } = await listen(t, {
    onFocus: () => { entered.resolve(); return gate.promise; },
    directionHub: { onAction: () => refusal(409, 'STALE') },
  });
  const pending = post({ sessionId: 'session' }, {}, '/focus');
  await entered.promise;
  try {
    assert.deepEqual(await post(memo), refusal(429, 'BUSY'));
    assert.deepEqual(await post(memo, {}, prefix + 'action?'), refusal(400, 'BAD_QUERY'));
  } finally {
    gate.resolve({ status: 200, json: { ok: true } });
    await pending;
  }
  assert.deepEqual(await post(memo), refusal(409, 'STALE'));
});
