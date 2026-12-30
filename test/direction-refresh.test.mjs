// allow: SIZE_OK — the assigned regression suite covers all three publication entry points.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers/temp.mjs';
import { makeFakePi, makeCtx } from './helpers/fake-pi.mjs';
import { createBriefingExtension } from '../extension.mjs';
import { openStore } from '../src/store.mjs';
import { createDirectionHubController } from '../src/direction-refresh.mjs';
import { buildViewModel, dataJsText, MAX_VM_BYTES, renderPage } from '../src/render.mjs';
import { createServerHost, readInstalledGeneration } from '../src/server-host.mjs';
import { DIRECTION_COMMIT_PATH, DIRECTION_LATEST_JS, DIRECTION_LATEST_JSON, readDirectionArtifact } from '../src/direction-publication.mjs';

const now = 1_800_000_000_000;
function fixture(t) {
  const { dir, onDispose } = tempDir(t, 'brief-direction-refresh-');
  const store = openStore(join(dir, 'briefing', 'state'));
  const doriStateDir = join(dir, 'fixture');
  const update = n => openStore(doriStateDir).replace('work-queue.json', {
    activeLanes: [{ key: 'lane', title: `Current ${n}` }],
    completedLanes: [{ key: 'past', title: `Research ${n}`, completedAt: now - 100 }],
    pendingActions: [{ key: 'request', title: `Review ${n}` }],
  });
  update(0);
  const events = [];
  function controller(opts = {}) {
    const hub = createDirectionHubController({
      store, stateDir: store.root, doriStateDir, ownGeneration: 70, readInstalledGeneration: () => 70,
      now: () => now, pollMs: 0, canReadProject: () => true, onChanged: event => events.push(event), ...opts,
    });
    onDispose(() => hub.stop());
    return hub;
  }
  return { dir, store, doriStateDir, controller, events, update, onDispose };
}

function committed(store) {
  const text = store.readText(DIRECTION_LATEST_JSON);
  assert.equal(readDirectionArtifact(store.root, `/${DIRECTION_LATEST_JSON}`), text);
  assert.equal(store.readText(DIRECTION_LATEST_JS), `window.__briefDirection&&window.__briefDirection(${text});`);
  const record = store.readRecord(DIRECTION_COMMIT_PATH);
  assert.deepEqual(record.lastGoodDescriptor, JSON.parse(text));
  return record.lastGoodDescriptor;
}
const board = store => JSON.parse(store.readText('data.js').split('window.__briefData(').at(-1).split(');')[0]);
const action = (row, expectedRevision, params) => ({
  targetId: row.id, expectedVersion: row.version, expectedRevision, requestId: randomUUID(), ...params,
});

for (const [generation, code] of [['generation-000071', 'stale_generation'], ['broken', 'unknown_generation']]) {
  test(`serverless session_start refuses ${code} without writing hub pointers`, async t => {
    const { store, doriStateDir, onDispose } = fixture(t);
    const installedFile = join(store.root, 'current.json');
    store.replace('current.json', { generation });
    const host = makeFakePi();
    const { ctx } = makeCtx();
    createBriefingExtension({ stateDir: store.root, generation: 70, installedFile, doriStateDir, server: false, env: {} })(host.pi);
    onDispose(() => host.emit('session_shutdown', {}, ctx));
    await host.emit('session_start', { reason: 'startup' }, ctx);
    for (const path of [DIRECTION_COMMIT_PATH, DIRECTION_LATEST_JSON, DIRECTION_LATEST_JS]) {
      assert.equal(store.readText(path), null, path);
    }
    assert.match(store.readText('sessions/sess-A/meta.json'), new RegExp(code));
  });
}

test('memo_add remains visible in its authorized project on live and offline pages, never after access loss', async t => {
  const { controller, store, doriStateDir } = fixture(t);
  let allowed;
  const canReadProject = key => allowed === undefined || key === allowed;
  const hub = controller({ canReadProject });
  await hub.refreshNow();
  const [row] = hub.queryInbox({ key: committed(store).key, tier: 1 }).json.items;
  allowed = row.projectKey;
  const added = await hub.onAction(action(row, 0, { action: 'memo_add', text: 'Private note' }));
  assert.equal(added.status, 200);
  const { key } = committed(store);
  const notes = hub.queryInbox({ key, tier: 2 }).json.items;
  assert.deepEqual(notes.map(m => [m.projectKey, m.targetId, m.memoId, m.title]),
    [[allowed, row.id, added.json.memoId, 'Private note']]);
  function offline() {
    assert.equal(renderPage(store, now, { generation: 70, doriStateDir, canReadProject }).ok, true);
    return store.readRecord(`direction-hub/data/${committed(store).key}/inbox-0.json`).items.filter(item => item.kind === 'memo');
  }
  assert.deepEqual(offline(), notes);
  allowed = null;
  assert.deepEqual(hub.queryInbox({ key, tier: 2 }).json.items, []);
  assert.deepEqual(offline(), []);
});

test('a populated install with a corrupt commit fails instead of claiming a successful re-render', t => {
  const { dir, store, doriStateDir } = fixture(t);
  store.replace('published.json', { seq: 42 });
  store.replace(DIRECTION_COMMIT_PATH, '{');
  const cli = fileURLToPath(new URL('../scripts/install.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [cli, '--agent-dir', dir, '--dori-state-dir', doriStateDir], { encoding: 'utf8' });
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /direction-hub: corrupt_commit/);
  assert.doesNotMatch(run.stdout, /re-rendered/);
  assert.equal(store.readText(DIRECTION_LATEST_JSON), null);
  assert.equal(store.readRecord('published.json').seq, 42);
});

test('five live edits, a synchronous render and a memo advance a single committed sequence without board churn', async t => {
  const { controller, store, update, doriStateDir, events } = fixture(t);
  const hub = await controller();
  const render = () => renderPage(store, now, { generation: 70, doriStateDir });
  assert.equal(render().ok, true);
  const initial = committed(store);
  assert.equal(board(store).directionCatalogue.key, initial.key);
  let published = store.readText('published.json');
  const seq = [initial.publishSeq];
  for (let i = 1; i <= 5; i++) {
    update(i);
    const pending = hub.refreshNow();
    if (i === 3) {
      assert.equal(render().ok, true);
      published = store.readText('published.json');
    }
    await pending;
    const latest = committed(store);
    seq.push(latest.publishSeq);
    assert.equal(hub.queryTracks({ key: latest.key }).json.items[0].title, `Current ${i}`);
    assert.equal(store.readText('published.json'), published);
  }
  const { key } = hub.getLatest().json;
  assert.equal(hub.queryInbox({ key: initial.key }).status, 409);
  const [row] = hub.queryInbox({ key, tier: 1 }).json.items;
  assert.equal(row.title, 'Review 5');
  const added = await hub.onAction(action(row, 0, { action: 'memo_add', text: 'Follow through' }));
  assert.equal(added.status, 200);
  assert.equal(added.json.revision, 1);
  assert.equal('state' in added.json, false);
  const last = committed(store);
  assert.equal(last.ownerRevision, 1);
  const [memo] = hub.queryInbox({ key: last.key, tier: 2 }).json.items;
  assert.deepEqual([memo.title, memo.memoId, memo.projectKey, memo.targetId],
    ['Follow through', added.json.memoId, row.projectKey, row.id]);
  assert.deepEqual([...seq, last.publishSeq], [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(store.readText('published.json'), published);
  assert.deepEqual(events.at(-1), { schema: 1, revision: last.publishSeq, snapshotKey: last.key });
});

test('fresh Dori-only install and reinstall both ship populated offline pages for their own generation', t => {
  const { dir, store, doriStateDir, update } = fixture(t);
  for (const gen of [1, 2]) {
    update(gen);
    const cli = fileURLToPath(new URL('../scripts/install.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [cli, '--agent-dir', dir, '--dori-state-dir', doriStateDir], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const latest = committed(store);
    assert.equal(latest.gen, gen);
    assert.equal(board(store).flags.directionHub, true);
    assert.equal(store.readRecord(`direction-hub/data/${latest.key}/tracks-0.json`).items[0].title, `Current ${gen}`);
  }
});

test('generation 70 yields even with a later capture clock and cancels both timers when current.json advances', async t => {
  const { store, controller, events, update } = fixture(t);
  const path = join(store.root, 'current.json');
  let tick = now;
  store.replace('current.json', { generation: 'generation-000070' });
  const timers = timerSet();
  const hub = await controller({ now: () => tick, readInstalledGeneration: () => readInstalledGeneration(path), pollMs: 500, timers });
  await hub.refreshNow();
  const before = committed(store);
  store.replace('current.json', { generation: 'generation-000071' });
  tick++;
  update(1);
  hub.scheduleRefresh();
  assert.equal((await hub.refreshNow()).skipped, 'stale_generation');
  assert.equal(hub.stale, true);
  assert.equal(timers.live.size, 0);
  assert.deepEqual(committed(store), before);
  assert.equal(events.length, 1);
});

test('a slow revision 1 rebuild reloads the committed revision 2 without emitting its older view', async t => {
  const { controller, events, store } = fixture(t);
  const fast = await controller();
  await fast.refreshNow();
  const { key } = fast.getLatest().json;
  const [row] = fast.queryArchive({ key, q: 'research', dateRange: '7d' }).json.items;
  assert.equal((await fast.onAction(action(row, 0, { action: 'ack' }))).status, 200);
  const gate = Promise.withResolvers(), ready = Promise.withResolvers();
  const slowEvents = [];
  const slow = await controller({ readInstalledGeneration: () => { ready.resolve(); return gate.promise; },
    onChanged: event => slowEvents.push(event) });
  const pending = slow.refreshNow();
  await ready.promise;
  assert.equal((await fast.onAction(action(row, 1, { action: 'bookmark' }))).status, 200);
  const last = committed(store);
  gate.resolve(70);
  assert.equal((await pending).skipped, 'stale_revision');
  assert.deepEqual(slow.getLatest().json, last);
  assert.deepEqual(slowEvents, []);
  assert.equal(events.length, 3);
  const [marked] = slow.queryArchive({ key: last.key, bookmarked: true }).json.items;
  assert.equal(marked.unread, false);
  assert.equal(slow.getDetail(row.id, { key: last.key }).json.items[0].bookmarked, true);
});

test('only verified commits emit, including after a torn pair, never on corrupt or unknown generation', async t => {
  const { store, controller } = fixture(t);
  const seen = [];
  let installed = 70;
  const hub = await controller({ readInstalledGeneration: () => installed,
    onChanged: () => seen.push(readDirectionArtifact(store.root, `/${DIRECTION_LATEST_JSON}`)) });
  await hub.refreshNow();
  const first = store.readText(DIRECTION_LATEST_JSON);
  store.replace(DIRECTION_LATEST_JS, 'torn');
  await hub.refreshNow();
  const second = store.readText(DIRECTION_LATEST_JSON);
  assert.notEqual(first, second);
  installed = 'unknown';
  assert.equal((await hub.refreshNow()).skipped, 'unknown_generation');
  installed = 70;
  store.replace(DIRECTION_COMMIT_PATH, '{');
  assert.equal((await hub.refreshNow()).skipped, 'corrupt_commit');
  assert.deepEqual(seen, [first, second]);
  assert.equal(hub.getLatest().status, 503);
});

function timerSet() {
  const live = new Set();
  const add = fn => { live.add(fn); return fn; };
  const remove = fn => live.delete(fn);
  return { live, setTimeout: add, setInterval: add, clearInterval: remove, clearTimeout: remove };
}

test('null Dori reads only briefing records and stop cancels polling, debounce and a suspended publish', async t => {
  const { controller, events, store } = fixture(t);
  store.replace('sessions/local/meta.json', { title: 'Briefing' });
  store.replace('decisions/000001.json', { id: 1, sessionId: 'local', question: 'Choose' });
  const timers = timerSet();
  const gate = Promise.withResolvers(), ready = Promise.withResolvers();
  let waiting = false;
  const hub = await controller({ doriStateDir: null, timers, pollMs: 500,
    readInstalledGeneration: () => { if (!waiting) return 70; ready.resolve(); return gate.promise; } });
  await hub.refreshNow();
  const latest = committed(store);
  assert.deepEqual(latest.coverage, { queue: 'missing', lanes: 'missing', active: 'unknown' });
  assert.equal(latest.readOnly, true);
  assert.deepEqual(hub.queryInbox({ key: latest.key }).json.items.map(item => [item.kind, item.decisionId, item.title]),
    [['decision', 1, '[REDACTED]']]);
  waiting = true;
  const pending = hub.refreshNow();
  await ready.promise;
  hub.scheduleRefresh();
  assert.equal(timers.live.size, 2);
  hub.stop();
  gate.resolve(70);
  await pending;
  assert.equal(timers.live.size, 0);
  assert.equal(events.length, 1);
  assert.deepEqual(committed(store), latest);
});

test('a full escaped board keeps the hub flag but omits the optional catalogue rather than overflowing', t => {
  const { store, doriStateDir } = fixture(t);
  const snap = { ...store.readSnapshot(), published: { seq: 1 }, readErrors: [{ rel: '<' }] };
  const options = { generation: 70, doriStateDir, stateDir: store.root };
  const base = buildViewModel(snap, now, options);
  snap.readErrors[0].rel += 'p'.repeat(MAX_VM_BYTES - Buffer.byteLength(dataJsText(base)));
  store.readSnapshot = () => structuredClone(snap);
  assert.equal(renderPage(store, now, options).ok, true);
  assert.equal(Buffer.byteLength(store.readText('data.js')), MAX_VM_BYTES);
  const vm = board(store);
  assert.equal(vm.flags.directionHub, true);
  assert.equal('directionCatalogue' in vm, false);
  assert.equal(committed(store).counts.tracks, 2);
});

test('the server owner activates a single hub and pause cancels a pending update before closing', async t => {
  const { store, update, doriStateDir, onDispose } = fixture(t);
  const timers = timerSet();
  const events = [];
  let hub;
  const host = createServerHost({
    stateDir: store.root, doriStateDir, sessionId: 'owner', generation: 70, installedGeneration: () => 70,
    timers, isEnabled: () => true, now: () => now,
    createBoardServer({ directionHub }) {
      hub = directionHub;
      return {
        start: async () => ({ port: 47099 }), close: async () => {}, sendPaused() {},
        sendDirectionHubChanged: event => events.push(event),
      };
    },
  });
  onDispose(() => host.release());
  await host.ensure();
  await hub.refreshNow();
  assert.equal(events.length, 1);
  const first = committed(store);
  update(2);
  host.notifyPublished();
  await host.onPaused();
  assert.equal(timers.live.size, 1, 'only the paused settings check survives');
  await hub.refreshNow();
  assert.deepEqual(committed(store), first);
  assert.equal(hub.getLatest().status, 503);
});

test('outage after healthy publish retains verified safe output read-only and recovers once work-queue returns', async t => {
  const { controller, store, doriStateDir } = fixture(t);
  const serial = 'SYNTH_OUTAGE_7788';
  mkdirSync(join(doriStateDir, 'lanes'), { recursive: true });
  const writeHealthy = (n) => openStore(doriStateDir).replace('work-queue.json', {
    s25Installs: [{ serial }],
    activeLanes: [{ key: 'lane', title: `Healthy ${n}` }],
    pendingActions: [{ key: 'request', title: `Review ${n}` }],
  });
  writeHealthy(0);
  store.replace('sessions/s1/meta.json', { title: 'Clean session' });
  store.replace('sessions/s1/briefs/000001.json', {
    at: now - 10, brief: { status: 'done', title: `Echo ${serial}`, headline: 'Clean headline' },
  });
  const hub = controller();
  assert.equal((await hub.refreshNow()).ok, true);
  const healthyDesc = committed(store);
  const healthyJson = store.readText(DIRECTION_LATEST_JSON);
  const healthyJs = store.readText(DIRECTION_LATEST_JS);
  assert.equal(hub.getLatest().json.readOnly, false);
  assert.equal(hub.queryTracks({ key: healthyDesc.key }).json.items[0].title, 'Healthy 0');
  const [initialBrief] = hub.queryInbox({ key: healthyDesc.key, tier: 3 }).json.items;
  assert.deepEqual([initialBrief.title, initialBrief.summary], ['[REDACTED]', 'Clean headline']);
  assert.doesNotMatch(healthyJson + healthyJs + store.readText(`direction-hub/data/${healthyDesc.key}/inbox-0.json`), new RegExp(serial));

  // Outage 1 (corrupt work-queue.json) + new unmasked session brief echoing the serial.
  store.replace('sessions/s2/meta.json', { title: 'Outage session' });
  store.replace('sessions/s2/briefs/000001.json', {
    at: now - 5, brief: { status: 'done', title: `Outage ${serial}`, headline: `Leak ${serial}` },
  });
  writeFileSync(join(doriStateDir, 'work-queue.json'), '{"broken":');
  const corruptRes = await hub.refreshNow();
  assert.deepEqual([corruptRes.ok, corruptRes.skipped], [false, 'deny_context_unavailable']);
  assert.equal(store.readText(DIRECTION_LATEST_JSON), healthyJson);
  assert.equal(store.readText(DIRECTION_LATEST_JS), healthyJs);
  assert.equal(hub.getLatest().json.readOnly, true);
  const [row] = hub.queryInbox({ key: healthyDesc.key, tier: 1 }).json.items;
  assert.equal((await hub.onAction(action(row, 0, { action: 'ack' }))).status, 503);

  // Outage 2 (deleted work-queue.json) still retains the prior verified safe snapshot.
  unlinkSync(join(doriStateDir, 'work-queue.json'));
  const missingRes = await hub.refreshNow({ polling: true });
  assert.deepEqual([missingRes.ok, missingRes.skipped], [false, 'deny_context_unavailable']);
  assert.equal(store.readText(DIRECTION_LATEST_JSON), healthyJson);

  // Recovery 1 (identical data via polling): must bypass the polling shortcut and clear readOnlyOutage.
  writeHealthy(0);
  const pollRecovered = await hub.refreshNow({ polling: true });
  assert.equal(pollRecovered.ok, true);
  assert.equal(pollRecovered.skipped, undefined);
  assert.equal(hub.getLatest().json.readOnly, false);
  assert.equal(hub.queryTracks({ key: committed(store).key }).json.items[0].title, 'Healthy 0');

  // Re-enter outage briefly, then recover with updated data and authoritative denySet.
  unlinkSync(join(doriStateDir, 'work-queue.json'));
  assert.deepEqual([(await hub.refreshNow()).ok, hub.getLatest().json.readOnly], [false, true]);
  writeHealthy(1);
  const recovered = await hub.refreshNow();
  assert.equal(recovered.ok, true);
  const nextDesc = committed(store);
  assert.ok(nextDesc.publishSeq > healthyDesc.publishSeq);
  assert.equal(hub.getLatest().json.readOnly, false);
  assert.equal(hub.queryTracks({ key: nextDesc.key }).json.items[0].title, 'Healthy 1');
  const inboxJson = store.readText(`direction-hub/data/${nextDesc.key}/inbox-0.json`);
  assert.doesNotMatch(store.readText(DIRECTION_LATEST_JSON) + store.readText(DIRECTION_LATEST_JS) + inboxJson, new RegExp(serial));
  assert.match(inboxJson, /Clean headline/);
  const [recoveredRow] = hub.queryInbox({ key: nextDesc.key, tier: 1 }).json.items;
  assert.equal(recoveredRow.title, 'Review 1');
  assert.equal((await hub.onAction(action(recoveredRow, 0, { action: 'ack' }))).status, 200);
});

test('cold start with missing doriStateDir publishes degraded read-only snapshot without leaking brief text', async t => {
  const { dir, controller, store } = fixture(t);
  const secret = 'SYNTH_COLD_5544';
  store.replace('sessions/cold/meta.json', { title: `Cold ${secret}` });
  store.replace('sessions/cold/briefs/000001.json', {
    at: now - 10, brief: { status: 'done', title: `Title ${secret}`, headline: `Headline ${secret}` },
  });
  const hub = controller({ doriStateDir: join(dir, 'does-not-exist-dori') });
  assert.equal((await hub.refreshNow()).ok, true);
  const latest = committed(store);
  assert.deepEqual(latest.coverage, { queue: 'missing', lanes: 'missing', active: 'unknown' });
  assert.equal(latest.readOnly, true);
  assert.equal(hub.getLatest().status, 200);
  const inboxItems = hub.queryInbox({ key: latest.key }).json.items;
  assert.equal(inboxItems.length, 1);
  assert.deepEqual([inboxItems[0].title, inboxItems[0].summary], ['[REDACTED]', '[REDACTED]']);
  const published = store.readText(DIRECTION_LATEST_JSON) + store.readText(DIRECTION_LATEST_JS)
    + store.readText(`direction-hub/data/${latest.key}/inbox-0.json`)
    + store.readText(`direction-hub/data/${latest.key}/archive-0.json`);
  assert.doesNotMatch(published, new RegExp(secret));
});
