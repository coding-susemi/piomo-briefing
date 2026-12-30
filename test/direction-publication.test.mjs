// allow: SIZE_OK — one publication protocol regression suite in the only authorized test file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers/temp.mjs';
import {
  publishDirectionHubLocked as publish, readDirectionArtifact as read, buildDirectionCatalogue,
  DIRECTION_COMMIT_PATH as commit, DIRECTION_LATEST_JSON as latest, DIRECTION_LATEST_JS as offline,
  DIRECTION_ERROR_PATH as errorPath, DIRECTION_PUBLISH_LOCK as lock, DIRECTION_DETAIL_BYTES, DIRECTION_INDEX_BYTES,
} from '../src/direction-publication.mjs';

const opts = { gen: 71, installedGen: null };
const data = 'direction-hub/data';
const fixture = t => openStore(tempDir(t, 'direction-pub-').dir);
const id = i => `dh_${i.toString(16).padStart(32, '0')}`;
const rows = (n, offset = 0) => Array.from({ length: n }, (_, i) => ({ id: id(i + offset), at: 900 - i, title: `Item ${i}` }));
const model = { ownerRevision: 4, sourceCapturedAt: 1000, archive: rows(1), tracks: [], inbox: [] };
const next = { ...model, ownerRevision: 5, archive: rows(2) };
const dirs = store => readdirSync(join(store.root, data)).filter(name => /^[a-f0-9]{64}$/.test(name));
const denied = () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
const intercept = (store, before) => ({ ...store, replace(rel, text) { before(rel, text); store.replace(rel, text); } });

function verifyPair(store) {
  const record = store.readRecord(commit);
  const text = store.readText(latest);
  const js = store.readText(offline);
  assert.equal(js, `window.__briefDirection&&window.__briefDirection(${text});`);
  assert.equal(record.jsonSha256, createHash('sha256').update(text).digest('hex'));
  assert.equal(record.jsSha256, createHash('sha256').update(js).digest('hex'));
  assert.deepEqual(record.lastGoodDescriptor, JSON.parse(text));
  for (const field of ['key', 'gen', 'ownerRevision', 'publishSeq', 'sourceCapturedAt']) {
    assert.equal(record[field], record.lastGoodDescriptor[field]);
  }
  assert.equal(read(store.root, `/${latest}`), text);
  return record;
}

test('ranked inbox, tracks and 120 archive rows publish bounded twins and 100 unique hot details', t => {
  const store = fixture(t);
  const archive = rows(120);
  const inbox = { tier1: rows(10, 120), tier2: rows(5, 130), tier3: archive.slice(0, 5) };
  const tracks = rows(10).map(row => ({ trackKey: row.id.replace('dh_', 'trk_') }));
  const result = publish(store, { ...model, inbox, archive, tracks }, opts);
  assert.equal(result.ok, true);
  const { key, lastGoodDescriptor } = verifyPair(store);
  const catalogue = buildDirectionCatalogue(lastGoodDescriptor);
  assert.equal(catalogue.key, key);
  assert.ok(Buffer.byteLength(JSON.stringify(catalogue)) < 2048);
  const base = `${data}/${key}`;
  const names = readdirSync(join(store.root, base));
  assert.equal(names.length, (5 + 1 + 1 + 100) * 2);
  for (const name of names.filter(n => n.endsWith('.json'))) {
    const text = read(store.root, `/${base}/${name}`);
    const js = store.readText(`${base}/${name.slice(0, -2)}`);
    assert.equal(js, `window.__briefDirection&&window.__briefDirection(${text});`);
    assert.ok(Buffer.byteLength(js) <= (name.startsWith('detail-') ? 256 : 128) * 1024);
    assert.equal(JSON.parse(text).gen, 71);
  }
  assert.deepEqual(store.readRecord(`${base}/inbox-0.json`).items, Object.values(inbox).flat());
  assert.deepEqual(store.readRecord(`${base}/tracks-0.json`).items, tracks);
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(store.readRecord(`${base}/archive-${i}.json`).items, archive.slice(i * 25, (i + 1) * 25));
  }
  assert.ok(names.includes(`detail-${id(134)}.json`));
  assert.ok(!names.includes(`detail-${id(119)}.json`));
});

test('verified rerun writes nothing, while a force refresh advances the sequence', t => {
  const store = fixture(t);
  const first = publish(store, model, opts);
  const writes = [];
  const rerun = publish(intercept(store, path => writes.push(path)), model, opts);
  assert.equal(rerun.ok, true);
  assert.deepEqual(writes, []);
  const forced = publish(store, model, { ...opts, force: true });
  assert.equal(forced.descriptor.publishSeq, first.descriptor.publishSeq + 1);
});

test('generation, detail bytes and pagination each bind a distinct immutable snapshot', t => {
  const store = fixture(t);
  const first = publish(store, next, opts);
  const base = `${data}/${first.key}`;
  const original = readdirSync(join(store.root, base)).map(name => [name, store.readText(`${base}/${name}`)]);
  const newer = { ...opts, gen: 72 };
  const second = publish(store, next, newer);
  assert.notEqual(first.key, second.key);
  for (const [name, text] of original) assert.equal(store.readText(`${base}/${name}`), text);
  const changed = { ...next, details: { [id(0)]: { summary: 'updated' } } };
  const third = publish(store, changed, newer);
  const fourth = publish(store, changed, { ...newer, pageSize: 1 });
  assert.equal(new Set([first.key, second.key, third.key, fourth.key]).size, 4);
  assert.deepEqual(dirs(store).sort(), [second.key, third.key, fourth.key].sort());
});

test('unknown or invalid installed generation fails closed under the lock without data writes', t => {
  const store = fixture(t);
  const writes = [];
  for (const installedGen of ['unknown', undefined, -1, 1.5, '71']) {
    const result = publish(intercept(store, path => writes.push(path)), model, { ...opts, installedGen });
    assert.deepEqual(result, { ok: false, skipped: 'unknown_generation' });
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(readdirSync(join(store.root, 'direction-hub')), []);
});

test('the installed and committed generations outrank capture time; both watermarks are monotonic', t => {
  const store = fixture(t);
  publish(store, model, opts);
  const current = verifyPair(store);
  const writes = [];
  const watched = intercept(store, path => writes.push(path));
  for (const [gen, installedGen, requiredGen] of [[70, 69, 71], [71, 72, 72]]) {
    assert.deepEqual(publish(watched, { ...model, sourceCapturedAt: 1100 }, { gen, installedGen, force: true }),
      { ok: false, skipped: 'stale_generation', requiredGen, current });
  }
  for (const stale of [{ ownerRevision: 3 }, { sourceCapturedAt: 999 }]) {
    assert.deepEqual(publish(watched, { ...next, ...stale }, opts), { ok: false, skipped: 'stale_revision', current });
  }
  assert.deepEqual(writes, []);
});

test('option capture time rejects stale changed content even with no timestamp on the model', t => {
  const store = fixture(t);
  publish(store, model, opts);
  const current = verifyPair(store);
  const undated = { ownerRevision: 4, archive: rows(2), inbox: [], tracks: [] };
  const writes = [];
  const result = publish(intercept(store, path => writes.push(path)), undated, { ...opts, sourceCapturedAt: 999 });
  assert.deepEqual(result, { ok: false, skipped: 'stale_revision', current });
  assert.deepEqual(writes, []);
  assert.deepEqual(verifyPair(store), current);
  assert.equal(publish(store, undated, { ...opts, sourceCapturedAt: 1001 }).ok, true);
  assert.equal(verifyPair(store).sourceCapturedAt, 1001);
});

test('public latest descriptor has the exact direction envelope without private retention metadata', t => {
  const store = fixture(t);
  const coverage = { queue: 'ok', lanes: 'missing', active: 'unknown' };
  const { key } = publish(store, { ...model, generatedAt: 1111, coverage, readOnly: true }, opts);
  assert.deepEqual(JSON.parse(read(store.root, `/${latest}`)), {
    ok: true, schema: 1, kind: 'latest', id: '', key, gen: 71, publishSeq: 1,
    sourceCapturedAt: 1000, generatedAt: 1111, ownerRevision: 4, counts: { inbox: 0, tracks: 0, archive: 1 },
    coverage, pages: { inbox: 1, tracks: 1, archive: 1 }, hasItems: true, readOnly: true,
  });
  const prior = verifyPair(store);
  for (const malformed of [{ kind: 'descriptor', id: 'latest' }, { ok: false }, { generatedAt: null },
    { coverage: [] }, { hasItems: false }, { readOnly: 'yes' }, { extra: 'private' }]) {
    const descriptor = { ...prior.lastGoodDescriptor, ...malformed };
    const text = JSON.stringify(descriptor);
    const js = `window.__briefDirection&&window.__briefDirection(${text});`;
    store.replace(latest, text);
    store.replace(offline, js);
    store.replace(commit, { ...prior, lastGoodDescriptor: descriptor, jsonSha256: createHash('sha256').update(text).digest('hex'),
      jsSha256: createHash('sha256').update(js).digest('hex') });
    assert.equal(read(store.root, `/${latest}`), null);
    assert.equal(publish(store, next, opts).skipped, 'corrupt_commit');
  }
});

for (const blocked of [false, true]) {
  test(`a torn pair is restored on phase-one LIMIT or reports recovery failure (blocked: ${blocked})`, t => {
    const store = fixture(t);
    publish(store, model, opts);
    const before = verifyPair(store);
    store.replace(latest, { ...before.lastGoodDescriptor, key: 'a'.repeat(64), publishSeq: 2 });
    assert.equal(read(store.root, `/${latest}`), null);
    const details = { [id(0)]: { note: 'x'.repeat(262144) } };
    const target = blocked ? intercept(store, path => path === latest && denied()) : store;
    const result = publish(target, { ...next, details }, opts);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'LIMIT');
    assert.deepEqual(store.readRecord(commit), before);
    if (blocked) {
      assert.equal(result.recoveryFailed, true);
      assert.equal(store.readRecord(errorPath).recoveryFailed, true);
      assert.equal(read(store.root, `/${latest}`), null);
    } else {
      assert.deepEqual(verifyPair(store), before);
    }
  });
}

test('invalid, inconsistent or unreadable commits cannot be overwritten', t => {
  const store = fixture(t);
  publish(store, model, opts);
  const valid = verifyPair(store);
  const writes = [];
  const watched = intercept(store, path => writes.push(path));
  for (const corrupt of ['{', 'null', { ...valid, gen: 0 }, { ...valid, jsSha256: 'f'.repeat(64) }]) {
    store.replace(commit, corrupt);
    assert.equal(publish(watched, next, opts).skipped, 'corrupt_commit');
  }
  store.replace(commit, valid);
  const unreadable = { ...watched, readText: (rel, limits) => rel === commit ? denied() : store.readText(rel, limits) };
  assert.equal(publish(unreadable, next, opts).skipped, 'corrupt_commit');
  assert.deepEqual(writes, []);
});

test('initial failure between pointers never exposes an uncommitted latest descriptor', t => {
  const store = fixture(t);
  const result = publish(intercept(store, rel => rel === offline && denied()), model, opts);
  assert.equal(result.ok, false);
  assert.equal(result.initialPublishAborted, true);
  assert.equal(store.readText(commit), null);
  assert.equal(read(store.root, `/${latest}`), null);
  assert.equal(store.readRecord(errorPath).error.code, 'EACCES');
});

test('failed recovery reports failure, retains every existing snapshot and never commits', t => {
  const store = fixture(t);
  for (const gen of [69, 70, 71]) publish(store, model, { ...opts, gen });
  const before = verifyPair(store);
  const keys = dirs(store);
  let attempted = false;
  const result = publish(intercept(store, path => {
    if (path === offline) { attempted = true; denied(); }
    if (attempted && path === latest) denied();
  }), next, opts);
  assert.equal(result.ok, false);
  assert.equal(result.recoveryFailed, true);
  assert.deepEqual(store.readRecord(commit), before);
  assert.equal(store.readRecord(errorPath).recoveryFailed, true);
  for (const key of keys) assert.ok(dirs(store).includes(key));
});

test('fresh publisher repairs a crash-torn pair and digest-only damage instead of skipping', t => {
  const store = fixture(t);
  const { key } = publish(store, model, opts);
  const prior = store.readRecord(latest);
  store.replace(latest, { ...prior, key: 'a'.repeat(64), publishSeq: 2 });
  assert.equal(read(store.root, `/${latest}`), null);
  assert.equal(publish(openStore(store.root), model, opts).ok, true);
  assert.equal(verifyPair(store).publishSeq, 2);
  assert.ok(dirs(store).includes(key));
  store.replace(offline, store.readText(offline) + ' ');
  assert.equal(publish(store, model, opts).ok, true);
  assert.equal(verifyPair(store).publishSeq, 3);
});

test('mid-pair EACCES restores both files from committed bytes even when the old script was torn', t => {
  const store = fixture(t);
  publish(store, model, opts);
  const before = verifyPair(store);
  store.replace(offline, 'broken');
  let blocked = false;
  const result = publish(intercept(store, path => {
    if (path === offline && !blocked) { blocked = true; denied(); }
  }), next, opts);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'EACCES');
  assert.deepEqual(verifyPair(store), before);
});

test('escaping counts toward both budgets and preserves the original text in the offline payload', t => {
  const store = fixture(t);
  const text = '</script>\u2028\u2029\ufffd';
  const archive = rows(2).map(row => ({ ...row, title: '<'.repeat(12000) + text }));
  const { key } = publish(store, { ...model, archive }, opts);
  const page = store.readText(`${data}/${key}/archive-1.json`);
  assert.doesNotMatch(page, /[<\u2028\u2029\ufffd]/);
  assert.deepEqual(JSON.parse(page).items, [archive[1]]);
  const before = verifyPair(store);
  const details = { [id(0)]: { note: '<'.repeat(Math.ceil(DIRECTION_DETAIL_BYTES / 6)) } };
  const result = publish(store, { ...next, details }, opts);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'LIMIT');
  assert.deepEqual(verifyPair(store), before);
});

test('a silently damaged write defeats both phase-two verification and a damaged restore', t => {
  const store = fixture(t);
  publish(store, model, opts);
  const prior = verifyPair(store);
  const faulty = { ...store, replace(rel, text) { store.replace(rel, rel === offline ? text + ' ' : text); } };
  const result = publish(faulty, next, opts);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VERIFY');
  assert.equal(result.recoveryFailed, true);
  assert.deepEqual(store.readRecord(commit), prior);
  assert.equal(read(store.root, `/${latest}`), null);
});

test('contending writer sees busy; release does not unlink a successor with another nonce', t => {
  const store = fixture(t);
  const other = { pid: process.pid, nonce: 'successor', at: 2 };
  const competing = [];
  const result = publish(intercept(store, path => {
    if (path.endsWith('/archive-0.json') || [latest, offline, commit].includes(path)) {
      competing.push(publish(store, next, opts));
      if (path === commit) store.replace(lock, other);
    }
  }), model, opts);
  assert.equal(result.ok, true);
  assert.deepEqual(competing, Array(4).fill({ skipped: 'busy', ok: false }));
  assert.deepEqual(store.readRecord(lock), other);
});

test('dead PID permits reclaim, publication, and matching lock release', t => {
  const store = openStore(fixture(t).root, { isAlive: pid => pid !== 12345 });
  store.writeNew(lock, { pid: 12345, nonce: 'dead', at: 1 });
  assert.equal(publish(store, model, opts).ok, true);
  assert.equal(store.readText(lock), null);
  assert.equal(verifyPair(store).gen, 71);
});

test('reader rejects traversal, scripts, symlink redirects and oversize pages', t => {
  const store = fixture(t);
  const { key } = publish(store, model, opts);
  const base = `${data}/${key}`;
  const alias = `${data}/${'b'.repeat(64)}`;
  symlinkSync(join(store.root, base), join(store.root, alias), process.platform === 'win32' ? 'junction' : 'dir');
  for (const path of [commit, offline, `${base}/../latest.json`, `${alias}/archive-0.json`, `${base}/archive-0.js`,
    `${base}/detail-dh_1.json`, `${base}/archive-0.json\n`]) assert.equal(read(store.root, `/${path}`), null);
  unlinkSync(join(store.root, alias));
  store.replace(`${base}/archive-0.json`, 'x'.repeat(DIRECTION_INDEX_BYTES + 1));
  assert.throws(() => read(store.root, `/${base}/archive-0.json`), { code: 'LIMIT' });
});
