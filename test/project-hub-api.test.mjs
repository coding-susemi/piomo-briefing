import './helpers/refuse-live-writes.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatBoardRoute } from '../src/board-routes.mjs';
import { DIRECTION_DETAIL_BYTES, DIRECTION_HOT_DETAIL_LIMIT } from '../src/direction-publication.mjs';
import { readDirectionSourcesSync } from '../src/direction-sources.mjs';
import { applyDirectionAction, DIRECTION_OWNER_PATH } from '../src/direction-state.mjs';
import { getCanonicalProject } from '../src/project-hub/identity.mjs';
import { createProjectHubApi, sanitizePublicErrorDetails } from '../src/project-hub-api.mjs';
import { ProjectHubError } from '../src/project-hub/schema.mjs';
import { openProjectHubStore } from '../src/project-hub/store.mjs';
import { createSyncBridge } from '../src/project-hub/sync-bridge.mjs';
import { createBoardServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers/temp.mjs';

const token = 'test-board-credential';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const SECRET = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
const atlasId = getCanonicalProject('memento-atlas').canonicalProjectId;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const TABLES = ['meta', 'projects', 'items', 'item_history', 'tombstones', 'turn_receipts', 'source_watermarks'];

// Every table of the ledger through a second read-only connection, so a write by any path shows up.
function dumpLedger(store) {
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  try {
    return Object.fromEntries(TABLES.map(name => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
  } finally {
    db.close();
  }
}

async function hub(t, { boardOptions = {} } = {}) {
  const { dir, onDispose } = tempDir(t, 'project-hub-t5-api-');
  const bridge = createSyncBridge();
  const triggers = [];
  const spy = { ...bridge, triggerSync: (reason, ctx) => { triggers.push(reason); return bridge.triggerSync(reason, ctx); } };
  const store = openProjectHubStore({ rootDir: join(dir, 'hub'), skipPreflight: true, syncBridge: spy });
  const board = createBoardServer({
    portBase: 0, portCount: 1, token, getViewModel: () => ({ seq: 1 }),
    getPage: ({ canonicalPath }) => `<html>${canonicalPath ?? '/'}</html>`,
    resolveBoardRoute: route => ({ status: 200, canonicalPath: formatBoardRoute(route) }),
    projectHubStore: store, projectHubSyncBridge: spy, ...boardOptions,
  });
  onDispose(async () => {
    await board.close();
    await bridge.whenSyncIdle();
    store.close();
  });
  const { port } = await board.start();
  const origin = `http://127.0.0.1:${port}`;
  function send(path, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers, signal: AbortSignal.timeout(5000) }, resolve);
      req.on('error', reject);
      req.end(body);
    }).then(async res => {
      const raw = await text(res);
      const isJson = String(res.headers['content-type']).startsWith('application/json');
      return { status: res.statusCode, headers: res.headers, raw, json: isJson ? JSON.parse(raw) : null };
    });
  }
  const post = (path, body) => send(path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Sec-Fetch-Site': 'same-origin', Origin: origin, 'X-Board-Token': token, 'Content-Type': 'application/json' },
  });
  const act = body => post('/api/project-hub/actions', body);
  return { dir, store, bridge, triggers, board, send, post, act };
}

test('startup triggers server_startup exactly once; without a store the routes do not exist', async t => {
  const { triggers, board, store } = await hub(t);
  assert.deepEqual(triggers, ['server_startup']);
  await board.start();
  assert.deepEqual(triggers, ['server_startup']);
  assert.equal(store.getLedgerVersion(), 0);

  const bare = createBoardServer({ portBase: 0, portCount: 1, token, getViewModel: () => ({ seq: 1 }) });
  t.after(() => bare.close());
  const { port } = await bare.start();
  const res = await new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path: '/api/project-hub/summary', signal: AbortSignal.timeout(5000) }, resolve)
      .on('error', reject).end();
  });
  await text(res);
  assert.equal(res.statusCode, 404);
});

test('250 items page through cursor/limit=50 with no duplicates, past the 100-hot and 256 KiB caps', async t => {
  const { store, send } = await hub(t);
  const body = 'Roadmap step detail. '.repeat(60);
  for (let i = 0; i < 250; i++) store.createDraft({ kind: 'roadmap', projectSlug: 'memento-atlas', title: `Step ${i}`, body });
  const seen = [];
  let bytes = 0;
  let cursor = '';
  let pages = 0;
  do {
    const res = await send(`/api/project-hub/projects/memento-atlas/items?cursor=${encodeURIComponent(cursor)}&limit=50`);
    assert.equal(res.status, 200);
    assert.equal(res.json.ledgerRev, 250);
    assert.ok(res.json.items.length <= 50);
    bytes += Buffer.byteLength(res.raw);
    seen.push(...res.json.items.map(item => item.id));
    cursor = res.json.nextCursor ?? '';
    pages++;
  } while (cursor);
  assert.equal(pages, 5);
  assert.equal(seen.length, 250);
  assert.equal(new Set(seen).size, 250);
  assert.ok(seen.length > DIRECTION_HOT_DETAIL_LIMIT);
  assert.ok(bytes > DIRECTION_DETAIL_BYTES);

  const summary = await send('/api/project-hub/summary');
  assert.equal(summary.status, 200);
  assert.equal(summary.json.projects.find(p => p.projectSlug === 'memento-atlas').total, 250);
  assert.deepEqual([summary.json.unclassifiedCount, summary.json.syncStatus.state], [0, 'disabled']);
  const filtered = await send('/api/project-hub/projects/memento-atlas/items?status=active&kind=roadmap');
  assert.deepEqual([filtered.status, filtered.json.items.length], [200, 0]);
  for (const bad of ['limit=0', 'limit=201', 'limit=5&limit=6', 'page=2', 'cursor=%%%', 'status=bogus']) {
    assert.equal((await send(`/api/project-hub/projects/memento-atlas/items?${bad}`)).status, 400, bad);
  }
  assert.equal((await send('/api/project-hub/projects/not-a-project/items')).status, 404);
});

test('CAS promote, stale 409 without mutation, manual ledger sync and /p/:projectId', async t => {
  const { store, triggers, send, post, act } = await hub(t);
  const created = await act({ action: 'create_draft', draft: { kind: 'idea', projectSlug: 'unclassified', title: 'Loose idea' } });
  assert.equal(created.status, 201);
  const { id } = created.json.item;
  assert.equal(created.json.item.version, 1);
  const promoted = await act({ action: 'promote', id, expectedVersion: 1, reason: 'ready', requestId: 'req-promote-1' });
  assert.equal(promoted.status, 200);
  assert.deepEqual([promoted.json.item.version, promoted.json.item.status], [2, 'active']);

  const before = dumpLedger(store);
  const stale = await act({ action: 'hold', id, expectedVersion: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'ERR_CONFLICT');
  assert.deepEqual(dumpLedger(store), before);
  assert.equal((await act({ action: 'promote', id: 'itm_missing', expectedVersion: 1 })).status, 404);
  assert.equal((await act({ action: 'promote', id, expectedVersion: 2, extra: true })).status, 400);
  assert.deepEqual(dumpLedger(store), before);

  const relinked = await act({ action: 'relink', id, targetProjectSlug: 'memento-atlas', expectedVersion: 2 });
  assert.deepEqual([relinked.status, relinked.json.item.projectSlug, relinked.json.item.version], [200, 'memento-atlas', 3]);
  const unclassified = await send('/api/project-hub/unclassified?cursor=&limit=10');
  assert.deepEqual([unclassified.status, unclassified.json.items.length], [200, 0]);

  const ledgerRev = store.getLedgerVersion();
  const synced = await post('/api/ledger/sync', {});
  assert.equal(synced.status, 200);
  assert.deepEqual([synced.json.status, synced.json.reason, synced.json.ledgerRev], ['no-op', 'cloud_sync_disabled', ledgerRev]);
  assert.equal(triggers.filter(r => r === 'manual_api').length, 1);
  assert.equal(triggers.filter(r => r === 'server_startup').length, 1);
  assert.equal(store.getLedgerVersion(), ledgerRev);
  assert.equal((await post('/api/ledger/sync', { force: true })).status, 400);

  const page = await send(`/p/${atlasId}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers['x-board-route'], `/p/${atlasId}`);
  assert.equal((await send('/health')).status, 200);
});

test('a secret in a draft is refused with 400, no ledger change and no echo', async t => {
  const { store, act } = await hub(t);
  const before = dumpLedger(store);
  for (const draft of [
    { kind: 'idea', projectSlug: 'memento-atlas', title: 'Leak', body: `token ${SECRET}` },
    { kind: SECRET, projectSlug: 'memento-atlas', title: 'Leak' },
  ]) {
    const res = await act({ action: 'create_draft', draft });
    assert.equal(res.status, 400);
    assert.equal(res.json.ok, false);
    assert.ok(!res.raw.includes(SECRET));
  }
  assert.deepEqual(dumpLedger(store), before);
});

test('owner.json acks and bookmarks never touch the ledger; hub writes never touch owner.json', async t => {
  const { dir, store, act, post } = await hub(t);
  const board = openStore(join(dir, 'board'));
  const targetId = `dh_${'a'.repeat(32)}`;
  const version = 'b'.repeat(64);
  const context = { now: 1234, canReadProject: key => key === 'demo',
    resolveAuthoritativeTarget: id => (id === targetId ? { targetId, version, projectKey: 'demo' } : null) };
  await act({ action: 'create_draft', draft: { kind: 'decision', projectSlug: 'memento-atlas', title: 'Seed' } });
  const before = dumpLedger(store);
  const marks = ['ack', 'bookmark', 'unack', 'unbookmark'];
  for (let i = 0; i < 10; i++) {
    const result = applyDirectionAction(board, { action: marks[i % 4], requestId: randomUUID(), targetId,
      expectedVersion: version, expectedRevision: i }, context);
    assert.equal(result.revision, i + 1);
  }
  assert.deepEqual(dumpLedger(store), before);

  const ownerPath = join(board.root, DIRECTION_OWNER_PATH);
  const ownerHash = sha256(fs.readFileSync(ownerPath));
  const created = await act({ action: 'create_draft', draft: { kind: 'idea', projectSlug: 'unclassified', title: 'Hub only' } });
  const { id } = created.json.item;
  assert.equal((await act({ action: 'hold', id, expectedVersion: 1 })).status, 200);
  assert.equal((await act({ action: 'discard', id, expectedVersion: 2, reason: 'dup' })).status, 200);
  assert.equal((await post('/api/ledger/sync', {})).status, 200);
  assert.equal(sha256(fs.readFileSync(ownerPath)), ownerHash);
  assert.equal(store.getLedgerVersion(), before.meta.find(r => r.key === 'ledger_rev').value * 1 + 3);
});

test('adc_expired and GAP_HOLD are exposed while local writes keep working and keep the 40-char SHA', async t => {
  const { store, bridge, send, post, act } = await hub(t);
  bridge.setCloudSyncEnabled(true);
  bridge.registerSyncRuntime(async () => {
    throw Object.assign(new Error('invalid_grant: reauth required'), { code: 'ERR_ADC_EXPIRED' });
  });
  store.setGapHold('dori-inbound-spool', 'spool pruned past the contiguous watermark');

  const synced = await post('/api/ledger/sync', {});
  assert.equal(synced.status, 503);
  assert.deepEqual([synced.json.code, synced.json.status], ['ADC_EXPIRED', 'adc_expired']);
  const status = await send('/api/project-hub/sync-status');
  assert.equal(status.status, 200);
  assert.deepEqual([status.json.state, status.json.cloudSyncEnabled, status.json.adcStatus.expired], ['adc_expired', true, true]);
  assert.deepEqual(Object.keys(status.json.adcStatus).sort(), ['checkedAt', 'code', 'expired', 'state']);
  assert.deepEqual(status.json.gapHolds.map(h => [h.source, h.gapHold]), [['dori-inbound-spool', true]]);
  assert.equal('gapReason' in status.json.gapHolds[0], false);

  const created = await act({ action: 'create_draft', draft: { kind: 'decision', projectSlug: 'memento-atlas',
    title: 'Landed fix', body: `commit ${SHA}` } });
  assert.equal(created.status, 201);
  const promoted = await act({ action: 'promote', id: created.json.item.id, expectedVersion: 1 });
  assert.equal(promoted.status, 200);
  const items = await send('/api/project-hub/projects/memento-atlas/items?limit=5');
  assert.equal(items.json.items[0].body, `commit ${SHA}`);
  const summary = await send('/api/project-hub/summary');
  assert.deepEqual([summary.json.syncStatus.state, summary.json.gapHolds.length], ['adc_expired', 1]);
  assert.equal('gapReason' in summary.json.gapHolds[0], false);
});

test('direction sources keep the commit SHA and hub slug from raw values and isolate legacy lanes', t => {
  const { dir } = tempDir(t, 'project-hub-t5-sources-');
  const cwd = 'C:/Users/TESTUSER/orca/projects/memento-atlas';
  fs.mkdirSync(join(dir, 'lanes'));
  fs.writeFileSync(join(dir, 'work-queue.json'), JSON.stringify({
    completedLanes: [{ key: 'ship', title: 'Shipped', commit: SHA, cwd, completedAt: 1 },
      { key: 'probe', title: 'Probe', commit: 'fedcba98'.repeat(5).toUpperCase(), sha256: 'fedcba98'.repeat(5), completedAt: 2 }],
  }));
  fs.writeFileSync(join(dir, 'lanes', 'ship.json'), JSON.stringify({ status: 'done', commit: SHA, cwd }));
  const sources = readDirectionSourcesSync({ doriStateDir: dir });
  const [ship, probe] = sources.queue.completedLanes;
  assert.deepEqual([ship.commit, ship.projectSlug], [SHA, 'memento-atlas']);
  assert.match(ship.cwd, /^\/cwd\//);
  assert.equal(probe.commit, '[REDACTED]');
  const lane = sources.lanes.get('ship');
  assert.deepEqual([lane.commit, lane.projectSlug], [SHA, 'memento-atlas']);
  assert.ok(!JSON.stringify({ queue: sources.queue, lanes: [...sources.lanes] }).includes('TESTUSER'));
  assert.deepEqual([sources.lanes.readOnly, sources.lanes.denyComplete], [true, true]);
  assert.ok(Object.isFrozen(lane));
  assert.throws(() => sources.lanes.set('ship', { status: 'completed' }), TypeError);
  assert.throws(() => sources.lanes.delete('ship'), TypeError);
});

test('B1: narrow HTTP action DTO forbids internal fields and blocks tombstone resurrection with 0 DB mutation', async t => {
  const { store, act } = await hub(t);
  const seed = await act({
    action: 'create_draft',
    draft: {
      projectSlug: 'memento-atlas',
      kind: 'idea',
      title: 'Tombstone target',
      body: 'Do not resurrect me',
      requestId: 'req-b1-seed',
    },
  });
  assert.equal(seed.status, 201);
  const { id: seedId } = seed.json.item;
  const discarded = await act({ action: 'discard', id: seedId, expectedVersion: 1, reason: 'obsolete', requestId: 'req-b1-discard' });
  assert.equal(discarded.status, 200);
  assert.equal(discarded.json.item.status, 'discarded');

  // Create a live unclassified item to test transition / relink strict allowlists too.
  const live = await act({
    action: 'create_draft',
    draft: {
      projectSlug: 'unclassified',
      kind: 'roadmap',
      title: 'Live item',
      body: 'Safe body',
      supersedes: seedId,
      possibleDuplicateOf: seedId,
    },
  });
  assert.equal(live.status, 201);
  const { id: liveId } = live.json.item;

  const before = dumpLedger(store);

  // 1) Normal resurrection attempt must fail with 409 ERR_TOMBSTONED and never expose contentFingerprint/sourceRef.
  const resurrect = await act({
    action: 'create_draft',
    draft: { projectSlug: 'memento-atlas', kind: 'idea', title: 'Tombstone target', body: 'Do not resurrect me' },
  });
  assert.equal(resurrect.status, 409);
  assert.equal(resurrect.json.ok, false);
  assert.equal(resurrect.json.code, 'ERR_TOMBSTONED');
  assert.equal(resurrect.json.details, undefined);
  assert.ok(!resurrect.raw.includes('contentFingerprint'));
  assert.ok(!resurrect.raw.includes('sourceRef'));
  assert.deepEqual(dumpLedger(store), before);

  // 2) Attempting to bypass tombstone or inject ANY internal/unknown field inside draft -> HTTP 400 + 0 DB mutation.
  const forbiddenDraftPayloads = [
    { projectSlug: 'memento-atlas', kind: 'idea', title: 'Tombstone target', body: 'Do not resurrect me', allowTombstoned: true },
    { projectSlug: 'memento-atlas', kind: 'idea', title: 'Tombstone target', body: 'Do not resurrect me', allowTombstoned: false },
    { projectSlug: 'memento-atlas', kind: 'idea', title: 'Tombstone target', body: 'Do not resurrect me', contentFingerprint: '0'.repeat(64) },
    { projectSlug: 'memento-atlas', kind: 'idea', title: 'Tombstone target', body: 'Do not resurrect me', sourceRef: 'discord:123456789012345678' },
    { projectSlug: 'memento-atlas', kind: 'idea', title: 'Fresh', metadata: { _turnReceipt: { source: 'x' } } },
    { projectSlug: 'memento-atlas', kind: 'idea', title: 'Fresh', actor: 'system-admin' },
    { projectSlug: 'memento-atlas', kind: 'idea', title: 'Fresh', cwd: 'C:\\Users\\USER\\secret' },
    { projectSlug: 'memento-atlas', kind: 'idea', title: 'Fresh', privateCwd: 'C:\\Users\\USER\\secret' },
    { projectSlug: 'memento-atlas', kind: 'idea', title: 'Fresh', projectHint: 'memento-atlas' },
    { projectSlug: 'memento-atlas', kind: 'idea', title: 'Fresh', projectName: 'Memento Atlas' },
    { projectSlug: 'memento-atlas', kind: 'idea', title: 'Fresh', unknownExtra: 'nope' },
  ];
  for (const draft of forbiddenDraftPayloads) {
    const res = await act({ action: 'create_draft', draft });
    assert.equal(res.status, 400, `expected 400 for draft keys: ${Object.keys(draft).join(',')}`);
    assert.equal(res.json.code, 'BAD_REQUEST');
    assert.deepEqual(dumpLedger(store), before);
  }

  // 3) Extra top-level keys on create_draft, promote, hold, discard, relink (including actor) -> HTTP 400 + 0 DB mutation.
  const forbiddenActionBodies = [
    { action: 'create_draft', draft: { kind: 'idea', title: 'Fresh' }, allowTombstoned: true },
    { action: 'create_draft', draft: { kind: 'idea', title: 'Fresh' }, actor: 'admin' },
    { action: 'promote', id: liveId, expectedVersion: 1, actor: 'admin' },
    { action: 'hold', id: liveId, expectedVersion: 1, actor: 'admin' },
    { action: 'discard', id: liveId, expectedVersion: 1, actor: 'admin' },
    { action: 'relink', id: liveId, targetProjectSlug: 'memento-atlas', expectedVersion: 1, actor: 'admin' },
    { action: 'relink', id: liveId, targetProjectSlug: 'memento-atlas', expectedVersion: 1, metadata: { a: 1 } },
    { action: 'promote', id: liveId, expectedVersion: 1, allowTombstoned: true },
    { action: 'clear_gap_hold', source: 'dori-inbound-spool' },
  ];
  for (const body of forbiddenActionBodies) {
    const res = await act(body);
    assert.equal(res.status, 400, `expected 400 for action body: ${JSON.stringify(body)}`);
    assert.equal(res.json.code, 'BAD_REQUEST');
    assert.deepEqual(dumpLedger(store), before);
  }

  // 4) Direct API check: createDraft receives a brand-new clean object, never the raw caller draft reference.
  let forwardedDraft = null;
  const spyApi = createProjectHubApi({
    store: {
      createDraft(d) {
        forwardedDraft = d;
        return { item: { id: 'itm_0123456789abcdef', version: 1 }, ledgerRev: 1, duplicate: false };
      },
    },
  });
  const callerDraft = { projectSlug: 'memento-atlas', kind: 'decision', title: 'Clean copy', body: 'Body text' };
  const spyRes = await spyApi.action({ action: 'create_draft', draft: callerDraft });
  assert.equal(spyRes.status, 201);
  assert.notEqual(forwardedDraft, callerDraft);
  assert.deepEqual(Object.keys(forwardedDraft).sort(), ['body', 'kind', 'projectSlug', 'title']);
});

test('B2: zero raw secret/path echo across conflict errors, ADC probe, bridge lastError, GAP_HOLD, and logs', async t => {
  const SYNTH_GH = 'ghp_1234567890abcdefghijklmnopqrstuv';
  const SYNTH_SK = 'sk-proj-1234567890abcdefghijklmnopqrstuv';
  const SYNTH_PATH = 'C:\\Users\\USER\\secret\\adc.json';
  const SYNTH_AWS = 'AKIA1234567890ABCDEF';
  const FORBIDDEN_SUBSTRINGS = [
    SYNTH_GH,
    SYNTH_SK,
    SYNTH_PATH,
    'C:/Users/USER/secret/adc.json',
    'secret\\adc.json',
    'secret/adc.json',
    SYNTH_AWS,
    'deadbeefdeadbeefdeadbeefdeadbeef',
  ];

  const loggedErrors = [];
  const consoleLines = [];
  const origConsole = { log: console.log, warn: console.warn, error: console.error };
  const captureConsole = (...args) => { consoleLines.push(args.map(a => (a instanceof Error ? `${a.name}:${a.message}:${a.stack ?? ''}` : String(a))).join(' ')); };
  console.log = captureConsole;
  console.warn = captureConsole;
  console.error = captureConsole;

  const assertCleanText = (payloadText, label) => {
    for (const needle of FORBIDDEN_SUBSTRINGS) {
      assert.ok(!payloadText.includes(needle), `${label} leaked forbidden substring: ${needle}`);
    }
  };

  try {
    // 1) Direct sanitizer unit checks on conflict, tombstone, gap_hold, and poisoned structural values.
    assert.deepEqual(
      sanitizePublicErrorDetails('ERR_CONFLICT', {
        itemId: 'itm_0123456789abcdef',
        expectedVersion: 1,
        actualVersion: 2,
        contentFingerprint: 'deadbeef'.repeat(8),
        sourceRef: SYNTH_GH,
        gapReason: `${SYNTH_SK} ${SYNTH_PATH}`,
        token: SYNTH_GH,
      }),
      { itemId: 'itm_0123456789abcdef', expectedVersion: 1, actualVersion: 2 },
    );
    assert.equal(
      sanitizePublicErrorDetails('ERR_CONFLICT', {
        itemId: SYNTH_GH,
        source: SYNTH_SK,
        expectedVersion: SYNTH_PATH,
        actualVersion: -1,
      }),
      undefined,
    );
    assert.equal(
      sanitizePublicErrorDetails('ERR_TOMBSTONED', {
        contentFingerprint: 'deadbeef'.repeat(8),
        sourceRef: `${SYNTH_GH} ${SYNTH_PATH}`,
      }),
      undefined,
    );
    assert.deepEqual(
      sanitizePublicErrorDetails('ERR_GAP_HOLD', {
        source: 'dori-inbound-spool',
        gapReason: `${SYNTH_GH} ${SYNTH_SK} ${SYNTH_PATH}`,
      }),
      { source: 'dori-inbound-spool' },
    );

    // 2) Full HTTP server test with poisoned store errors, ADC probe, bridge lastError, and GAP_HOLD gapReason.
    let adcMode = 'return_secrets';
    let conflictMode = null;
    let bridgeMode = 'real';

    const { dir, onDispose } = tempDir(t, 'project-hub-t5-b2-');
    const realStore = openProjectHubStore({ rootDir: join(dir, 'hub'), skipPreflight: true });
    const seed = realStore.createDraft({ projectSlug: 'memento-atlas', kind: 'decision', title: 'B2 seed', body: 'ok' });

    // Inject raw secrets + Windows path directly into SQLite source_watermarks.gap_reason AND a poisoned source row.
    const rwDb = new DatabaseSync(realStore.dbPath);
    try {
      const ts = '2027-01-02T05:00:00.000Z';
      rwDb.prepare(`
        INSERT INTO source_watermarks (source, last_contiguous_id, gap_hold, gap_reason, gap_detected_at, updated_at)
        VALUES (?, '100', 1, ?, ?, ?)
      `).run('dori-inbound-spool', `Pruned ${SYNTH_GH} ${SYNTH_SK} ${SYNTH_PATH}`, ts, ts);
      rwDb.prepare(`
        INSERT INTO source_watermarks (source, last_contiguous_id, gap_hold, gap_reason, gap_detected_at, updated_at)
        VALUES (?, '101', 1, ?, ?, ?)
      `).run(SYNTH_SK, `Path ${SYNTH_PATH}`, ts, ts);
    } finally {
      rwDb.close();
    }

    const wrappedStore = {
      ...realStore,
      promoteItem(id, opts) {
        if (conflictMode === 'conflict_secret') {
          throw new ProjectHubError(
            'ERR_CONFLICT',
            `Version mismatch ${SYNTH_GH} ${SYNTH_SK} ${SYNTH_PATH}`,
            {
              status: 409,
              details: {
                itemId: seed.item.id,
                expectedVersion: 1,
                actualVersion: 9,
                contentFingerprint: 'deadbeef'.repeat(8),
                sourceRef: SYNTH_GH,
                gapReason: `${SYNTH_SK} ${SYNTH_PATH}`,
                credentialsPath: SYNTH_PATH,
              },
            },
          );
        }
        if (conflictMode === 'gap_hold_secret') {
          throw new ProjectHubError(
            'ERR_GAP_HOLD',
            `GAP_HOLD active ${SYNTH_GH} ${SYNTH_SK} ${SYNTH_PATH}`,
            { status: 409, details: { source: 'dori-inbound-spool', gapReason: `${SYNTH_GH} ${SYNTH_SK} ${SYNTH_PATH}` } },
          );
        }
        if (conflictMode === 'unknown_hub_code') {
          throw new ProjectHubError(
            SYNTH_GH,
            `Unknown code ${SYNTH_SK} ${SYNTH_PATH}`,
            { status: 409, details: { token: SYNTH_GH } },
          );
        }
        if (conflictMode === 'unexpected_secret') {
          throw Object.assign(
            new Error(`DB boom ${SYNTH_GH} ${SYNTH_SK} ${SYNTH_PATH}`),
            { code: SYNTH_AWS, details: { token: SYNTH_GH, path: SYNTH_PATH } },
          );
        }
        if (conflictMode === 'non_error_secret') {
          throw `Raw throw ${SYNTH_GH} ${SYNTH_SK} ${SYNTH_PATH}`;
        }
        return realStore.promoteItem(id, opts);
      },
    };

    const realBridge = createSyncBridge();
    realBridge.setCloudSyncEnabled(true);
    realBridge.registerSyncRuntime(async () => {
      throw Object.assign(
        new Error(`invalid_grant ${SYNTH_GH} ${SYNTH_SK} ${SYNTH_PATH}`),
        { code: 'ERR_ADC_EXPIRED' },
      );
    });

    const spyBridge = {
      triggerSync(reason, ctx) {
        if (reason === 'server_startup') {
          return Promise.reject(Object.assign(
            new Error(`startup fail ${SYNTH_GH} ${SYNTH_SK} ${SYNTH_PATH}`),
            { code: SYNTH_GH },
          ));
        }
        return realBridge.triggerSync(reason, ctx);
      },
      getSyncStatus() {
        const base = realBridge.getSyncStatus();
        if (bridgeMode === 'poisoned_last_error') {
          return {
            ...base,
            adcExpired: false,
            lastError: {
              code: SYNTH_GH,
              message: `Bridge fail ${SYNTH_GH} ${SYNTH_SK} ${SYNTH_PATH}`,
              details: { token: SYNTH_SK, credentialsPath: SYNTH_PATH },
              at: SYNTH_PATH,
              triggerReason: SYNTH_SK,
              stderr: SYNTH_PATH,
            },
          };
        }
        return base;
      },
    };

    const board = createBoardServer({
      portBase: 0,
      portCount: 1,
      token,
      getViewModel: () => ({ seq: 1 }),
      onError: (key, err) => {
        loggedErrors.push({ key, name: err?.name, code: err?.code, message: err?.message, stack: err?.stack });
      },
      projectHubStore: wrappedStore,
      projectHubSyncBridge: spyBridge,
      getProjectHubAdcStatus: async () => {
        if (adcMode === 'return_secrets') {
          return {
            state: 'expired',
            expired: true,
            code: 'ERR_ADC_EXPIRED',
            checkedAt: '2027-01-02T05:10:00.000Z',
            stderr: `Failed reading ${SYNTH_PATH} with ${SYNTH_GH}`,
            message: `Token rejected: ${SYNTH_SK}`,
            credentialsPath: SYNTH_PATH,
            accessToken: SYNTH_GH,
            extra: { secret: SYNTH_SK },
          };
        }
        if (adcMode === 'poisoned_code') {
          return {
            ok: false,
            code: SYNTH_AWS,
            checkedAt: SYNTH_PATH,
            stderr: `${SYNTH_GH} ${SYNTH_SK}`,
          };
        }
        throw Object.assign(
          new Error(`ADC probe crashed ${SYNTH_GH} ${SYNTH_SK} ${SYNTH_PATH}`),
          { code: SYNTH_SK, stderr: SYNTH_PATH },
        );
      },
    });
    onDispose(async () => {
      await board.close();
      await realBridge.whenSyncIdle();
      realStore.close();
    });

    const { port } = await board.start();
    const origin = `http://127.0.0.1:${port}`;
    const send = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers, signal: AbortSignal.timeout(5000) }, resolve);
      req.on('error', reject);
      req.end(body);
    }).then(async res => {
      const raw = await text(res);
      return { status: res.statusCode, raw, json: JSON.parse(raw) };
    });
    const post = (path, body) => send(path, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Sec-Fetch-Site': 'same-origin', Origin: origin, 'X-Board-Token': token, 'Content-Type': 'application/json' },
    });

    // Trigger bridge sync failure so realBridge.lastError has raw secrets in .message.
    const syncFail = await post('/api/ledger/sync', {});
    assert.equal(syncFail.status, 503);
    assert.equal(syncFail.json.code, 'ADC_EXPIRED');
    assertCleanText(syncFail.raw, 'POST /api/ledger/sync (ADC_EXPIRED)');

    // Check GET /api/project-hub/sync-status with ADC returning secrets + realBridge.lastError + SQLite GAP_HOLD secrets.
    const st1 = await send('/api/project-hub/sync-status');
    assert.equal(st1.status, 200);
    assert.deepEqual(Object.keys(st1.json.adcStatus).sort(), ['checkedAt', 'code', 'expired', 'state']);
    assert.deepEqual(st1.json.adcStatus, {
      state: 'expired',
      expired: true,
      code: 'ERR_ADC_EXPIRED',
      checkedAt: '2027-01-02T05:10:00.000Z',
    });
    assert.deepEqual(Object.keys(st1.json.lastSync.error).sort(), ['at', 'code', 'triggerReason']);
    assert.equal(st1.json.lastSync.error.code, 'ERR_ADC_EXPIRED');
    assert.equal(st1.json.lastSync.error.triggerReason, 'manual_api');
    assert.equal('message' in st1.json.lastSync.error, false);
    assert.deepEqual(st1.json.gapHolds.map(g => g.source).sort(), ['dori-inbound-spool', 'unknown_source']);
    for (const g of st1.json.gapHolds) {
      assert.deepEqual(Object.keys(g).sort(), ['gapDetectedAt', 'gapHold', 'source', 'updatedAt']);
    }
    assertCleanText(st1.raw, 'GET /api/project-hub/sync-status (adc return_secrets)');

    // Check GET /api/project-hub/summary also strips GAP_HOLD gapReason and secrets.
    const sum1 = await send('/api/project-hub/summary');
    assert.equal(sum1.status, 200);
    assert.equal(sum1.json.gapHolds.length, 2);
    for (const g of sum1.json.gapHolds) {
      assert.deepEqual(Object.keys(g).sort(), ['gapDetectedAt', 'gapHold', 'source', 'updatedAt']);
    }
    assertCleanText(sum1.raw, 'GET /api/project-hub/summary');

    // Check ADC probe returning poisoned AWS code & poisoned timestamp + poisoned bridge.lastError.
    adcMode = 'poisoned_code';
    bridgeMode = 'poisoned_last_error';
    const st2 = await send('/api/project-hub/sync-status');
    assert.equal(st2.status, 200);
    assert.equal(st2.json.adcStatus.state, 'error');
    assert.equal(st2.json.adcStatus.code, 'ADC_ERROR');
    assert.match(st2.json.adcStatus.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(st2.json.lastSync.error, { code: 'ERR_REMOTE_SYNC', at: null, triggerReason: null });
    assertCleanText(st2.raw, 'GET /api/project-hub/sync-status (poisoned_code + poisoned_last_error)');

    // Check ADC probe throwing Error with raw secrets & paths.
    adcMode = 'throw_secrets';
    const st3 = await send('/api/project-hub/sync-status');
    assert.equal(st3.status, 200);
    assert.equal(st3.json.adcStatus.state, 'error');
    assert.equal(st3.json.adcStatus.code, 'ADC_PROBE_FAILED');
    assertCleanText(st3.raw, 'GET /api/project-hub/sync-status (adc throw_secrets)');

    // Check conflict error with raw secrets in err.message & err.details.
    conflictMode = 'conflict_secret';
    const conf = await post('/api/project-hub/actions', { action: 'promote', id: seed.item.id, expectedVersion: 1 });
    assert.equal(conf.status, 409);
    assert.equal(conf.json.code, 'ERR_CONFLICT');
    assert.equal(conf.json.message, 'Version conflict');
    assert.deepEqual(conf.json.details, { itemId: seed.item.id, expectedVersion: 1, actualVersion: 9 });
    assertCleanText(conf.raw, 'POST /api/project-hub/actions (conflict_secret)');

    // Check ERR_GAP_HOLD with raw secrets/paths in err.message and err.details.gapReason.
    conflictMode = 'gap_hold_secret';
    const gapErr = await post('/api/project-hub/actions', { action: 'promote', id: seed.item.id, expectedVersion: 1 });
    assert.equal(gapErr.status, 409);
    assert.equal(gapErr.json.code, 'ERR_GAP_HOLD');
    assert.equal(gapErr.json.message, 'Source is paused by gap hold');
    assert.deepEqual(gapErr.json.details, { source: 'dori-inbound-spool' });
    assertCleanText(gapErr.raw, 'POST /api/project-hub/actions (gap_hold_secret)');

    // Check unknown/poisoned ProjectHubError code maps to 500 INTERNAL with 0 secret echo.
    conflictMode = 'unknown_hub_code';
    const unkCode = await post('/api/project-hub/actions', { action: 'promote', id: seed.item.id, expectedVersion: 1 });
    assert.equal(unkCode.status, 500);
    assert.equal(unkCode.json.code, 'INTERNAL');
    assert.equal(unkCode.json.details, undefined);
    assertCleanText(unkCode.raw, 'POST /api/project-hub/actions (unknown_hub_code)');

    // Check unexpected store Error & non-Error throw with raw secrets.
    conflictMode = 'unexpected_secret';
    const unexp = await post('/api/project-hub/actions', { action: 'promote', id: seed.item.id, expectedVersion: 1 });
    assert.equal(unexp.status, 500);
    assert.equal(unexp.json.code, 'INTERNAL');
    assert.equal(unexp.json.message, 'Internal server error');
    assert.equal(unexp.json.details, undefined);
    assertCleanText(unexp.raw, 'POST /api/project-hub/actions (unexpected_secret)');

    conflictMode = 'non_error_secret';
    const nonErr = await post('/api/project-hub/actions', { action: 'promote', id: seed.item.id, expectedVersion: 1 });
    assert.equal(nonErr.status, 500);
    assert.equal(nonErr.json.code, 'INTERNAL');
    assertCleanText(nonErr.raw, 'POST /api/project-hub/actions (non_error_secret)');

    // Check ERR_IMMUTABLE_SLUG on real store returns only validated canonical slugs + itemId.
    const immut = await post('/api/project-hub/actions', {
      action: 'relink',
      id: seed.item.id,
      targetProjectSlug: 'piomo-briefing',
      expectedVersion: 1,
    });
    assert.equal(immut.status, 409);
    assert.equal(immut.json.code, 'ERR_IMMUTABLE_SLUG');
    assert.deepEqual(immut.json.details, {
      itemId: seed.item.id,
      currentSlug: 'memento-atlas',
      targetSlug: 'piomo-briefing',
    });
    assertCleanText(immut.raw, 'POST /api/project-hub/actions (ERR_IMMUTABLE_SLUG)');

    // Verify all captured onError logs (startup sync + ADC probe + unexpected errors) and console output have 0 secret echo.
    const loggedCodes = new Set(loggedErrors.map(e => e.code));
    assert.ok(loggedCodes.has('STARTUP_SYNC_FAILED'), `expected STARTUP_SYNC_FAILED in ${[...loggedCodes]}`);
    assert.ok(loggedCodes.has('ADC_PROBE_FAILED'), `expected ADC_PROBE_FAILED in ${[...loggedCodes]}`);
    assert.ok(loggedCodes.has('INTERNAL'), `expected INTERNAL in ${[...loggedCodes]}`);
    for (const entry of loggedErrors) {
      assert.equal(entry.name, 'ProjectHubApiError');
      assertCleanText(JSON.stringify(entry), `onError(${entry.code})`);
    }
    assertCleanText(consoleLines.join('\n'), 'captured console output');
  } finally {
    console.log = origConsole.log;
    console.warn = origConsole.warn;
    console.error = origConsole.error;
  }
});

const PANEL_ASSETS = [
  {
    route: '/project-hub-panel.mjs',
    mime: 'text/javascript; charset=utf-8',
    diskPath: fileURLToPath(new URL('../src/page/project-hub-panel.mjs', import.meta.url)),
  },
  {
    route: '/project-hub-panel.css',
    mime: 'text/css; charset=utf-8',
    diskPath: fileURLToPath(new URL('../src/page/project-hub-panel.css', import.meta.url)),
  },
];

test('panel assets serve allowlisted disk files with exact MIME and same-origin gate when projectHubStore is enabled', async t => {
  const { send } = await hub(t);
  const apiCross = await send('/api/project-hub/summary', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(apiCross.status, 403);
  assert.equal(apiCross.json.code, 'FORBIDDEN_SITE');

  for (const { route, mime, diskPath } of PANEL_ASSETS) {
    const expected = fs.readFileSync(diskPath, 'utf8');
    assert.ok(expected.length > 0, `expected non-empty ${route}`);

    for (const headers of [{ 'Sec-Fetch-Site': 'same-origin' }, { 'Sec-Fetch-Site': 'none' }, {}]) {
      const res = await send(route, { headers });
      assert.equal(res.status, 200, `${route} (${JSON.stringify(headers)})`);
      assert.equal(res.headers['content-type'], mime);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['x-frame-options'], 'DENY');
      assert.equal(res.headers['referrer-policy'], 'no-referrer');
      assert.equal(res.raw, expected);
    }

    for (const badSite of ['cross-site', 'same-site']) {
      const rejected = await send(route, { headers: { 'Sec-Fetch-Site': badSite } });
      assert.equal(rejected.status, apiCross.status, `${route} ${badSite}`);
      assert.deepEqual(rejected.json, { ok: false, code: 'FORBIDDEN_SITE' });
    }

    for (const method of ['HEAD', 'POST']) {
      const res = await send(route, { method, headers: { 'Sec-Fetch-Site': 'same-origin' } });
      assert.equal(res.status, 405, `${method} ${route}`);
      assert.equal(res.headers.allow, 'GET');
    }

    assert.equal((await send(`${route}/../server.mjs`, { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 404);
  }

  const denied = await hub(t, { boardOptions: { canReadProject: () => false } });
  for (const { route } of PANEL_ASSETS) {
    const res = await denied.send(route, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(res.status, 403, `${route} unauthorized`);
    assert.deepEqual(res.json, { ok: false, code: 'UNAUTHORIZED' });
  }
});

test('panel assets return 404 when projectHubStore is not enabled', async t => {
  const bare = createBoardServer({ portBase: 0, portCount: 1, token, getViewModel: () => ({ seq: 1 }) });
  t.after(() => bare.close());
  const { port } = await bare.start();
  const get = (path, headers = {}) => new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, headers, signal: AbortSignal.timeout(5000) }, resolve)
      .on('error', reject).end();
  }).then(async res => ({ status: res.statusCode, body: await text(res) }));

  for (const { route } of PANEL_ASSETS) {
    assert.equal((await get(route, { 'Sec-Fetch-Site': 'same-origin' })).status, 404, `${route} same-origin`);
    assert.equal((await get(route)).status, 404, `${route} no header`);
  }
});
