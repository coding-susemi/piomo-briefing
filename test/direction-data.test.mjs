// allow: SIZE_OK — the only permitted test file for the Direction client, shared UI and transport race regressions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { openStore } from '../src/store.mjs';
import { publishDirectionHubLocked } from '../src/direction-publication.mjs';
import { tempDir } from './helpers/temp.mjs';

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const script = (ctx, name) => runInContext(source(`../src/page/${name}.js`), ctx, { filename: `${name}.js` });
const key = 'a'.repeat(64), id = 'dh_' + 'b'.repeat(32), version = 'c'.repeat(64);
const row = { id, title: '작업 기록', version };
const reply = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });
const first = api => new Promise(resolve => api.onBootstrap(resolve));

function boot(protocol, transport) {
  const document = {
    createElement: () => new EventTarget(), head: { appendChild: sc => transport.append(ctx, sc) },
    querySelector: selector => selector === 'meta[name="omo-board-token"]' ? { getAttribute: () => 'fixture' } : null,
  };
  const ctx = createContext({ location: { protocol }, document, fetch: transport.fetch, crypto, AbortSignal });
  ctx.window = ctx;
  script(ctx, 'roadmap-data');
  script(ctx, 'direction-data');
  return ctx.BriefDirectionData;
}

test('only exact immutable Direction stems reach the shared classic script sink', () => {
  const paths = [];
  const ctx = createContext({ document: { head: { appendChild: sc => paths.push(sc.src) } } });
  script(ctx, 'roadmap-data');
  const append = ctx.BriefRoadmapData.directionScript;
  append({}, 'latest', 'latest', '');
  for (const [kind, identity] of [['inbox', '0'], ['tracks', '2'], ['archive', '4'], ['detail', id]]) append({}, key, kind, identity);
  for (const [k, kind, identity] of [
    ['latest', 'latest', '0'], [key, 'latest', ''], ['../owner', 'inbox', '0'], ['z'.repeat(64), 'inbox', '0'],
    [key, 'owner', '0'], [key, 'tracks', '../owner'], [key, 'archive', '4\n'], [key, 'archive', '1.js'],
    [key, 'detail', id + 'a'], [key, 'detail', '0'], [key, 'inbox', id], [key, 'inbox', ['0']], [[key], 'tracks', '0'],
  ]) assert.throws(() => append({}, k, kind, identity), { name: 'TypeError', message: 'Invalid direction artifact' });
  assert.deepEqual(paths, ['direction-hub/data/latest.js',
    ...['inbox-0', 'tracks-2', 'archive-4', `detail-${id}`].map(stem => `direction-hub/data/${key}/${stem}.js`)]);
});

test('file board with no VM bootstraps real publication twins, loads requested pages only and refuses all writes', async t => {
  const store = openStore(tempDir(t, 'direction-client-').dir);
  const requests = [];
  const { descriptor } = publishDirectionHubLocked(store, {
    inbox: [row], tracks: [{ trackKey: 'job' }], archive: [row], ownerRevision: 2, sourceCapturedAt: 1,
  }, { gen: 7, installedGen: null });
  let network = 0;
  const api = boot('file:', {
    fetch() { network++; },
    append(ctx, sc) {
      requests.push(sc.src);
      ctx.document.currentScript = sc;
      runInContext(store.readText(sc.src), ctx);
      ctx.document.currentScript = null;
      sc.dispatchEvent(new Event('load'));
    },
  });
  const state = await first(api);
  const prefix = `direction-hub/data/${descriptor.key}/`;
  assert.equal(state.inbox.items[0].title, row.title);
  assert.deepEqual(requests, ['direction-hub/data/latest.js', prefix + 'inbox-0.js']);
  assert.equal((await api.loadTracks()).items[0].trackKey, 'job');
  assert.equal((await api.loadArchive()).items[0].id, id);
  assert.equal((await api.loadDetail(id)).items[0].version, version);
  assert.deepEqual(requests.slice(2), ['tracks-0', 'archive-0', `detail-${id}`].map(stem => prefix + stem + '.js'));
  await assert.rejects(api.postAction({ action: 'bookmark', targetId: id }), { code: 'READ_ONLY' });
  await api.onSseChanged({ schema: 1, snapshotKey: key, revision: 4 });
  assert.equal(network, 0);
  assert.equal(requests.length, 5);
});

function latest(revision) {
  return {
    ok: true, schema: 1, kind: 'latest', id: '', gen: 7, ownerRevision: revision, key: String(revision).repeat(64),
    readOnly: false, pages: { inbox: 1, tracks: 1, archive: 1 }, counts: { inbox: revision ? 1 : 0, tracks: 0, archive: 0 },
    hasItems: revision > 0, coverage: {},
  };
}
function inbox(d) {
  return { ok: true, schema: 1, kind: 'inbox', id: '', key: d.key, gen: d.gen, ownerRevision: d.ownerRevision,
    page: 0, totalPages: 1, total: d.counts.inbox, items: d.hasItems ? [row] : [] };
}

test('missing, corrupt or mismatched offline artifacts settle degraded, never as an empty inbox', async () => {
  for (const patch of [null, { key: '../owner' }, { gen: -1 }, { schema: 2 }, { kind: 'tracks' }, { id: '0' }]) {
    const api = boot('file:', {
      append(ctx, sc) {
        if (!patch) return sc.dispatchEvent(new Event('error'));
        ctx.document.currentScript = sc;
        ctx.__briefDirection({ ...latest(0), ...patch });
      },
    });
    const state = await first(api);
    assert.equal(api.isReady(), false);
    assert.equal(state.degraded, true);
    assert.match(state.error, /오프라인/);
    assert.equal(state.inbox, null);
  }
});

test('an empty file board checks page identities before it reports a valid empty snapshot', async () => {
  const d = latest(0);
  for (const patch of [null, { schema: 2 }, { kind: 'archive' }, { key }, { gen: 8 }, { id }, { page: 1 }]) {
    let network = 0;
    const api = boot('file:', {
      fetch() { network++; },
      append(ctx, sc) {
        ctx.document.currentScript = sc;
        ctx.__briefDirection(sc.src.endsWith('latest.js') ? d : { ...inbox(d), id: undefined, ...patch });
      },
    });
    assert.equal((await first(api)).status, patch ? 'degraded' : 'empty');
    assert.equal(network, 0);
  }
});

test('HTTP never shows an empty queue when latest is unavailable or malformed; a retry recovers', async () => {
  const d = latest(0);
  const responses = [reply({ code: 'NOT_FOUND' }, 404), reply({ ...d, readOnly: 'false' }), reply(d)];
  const api = boot('http:', { fetch: path => path.endsWith('latest.json') ? responses.shift() : reply(inbox(d)) });
  assert.equal((await first(api)).status, 'degraded');
  assert.equal((await api.refresh()).status, 'degraded');
  assert.equal(api.getState().readOnly, true);
  assert.equal((await api.refresh()).status, 'empty');
});

test('HTTP first item arrives without a VM; stale action refreshes revision once and leaves the draft untouched', async () => {
  const gets = [], posts = [], notifications = [];
  let d = latest(0);
  const api = boot('https:', {
    async fetch(path, options) {
      if (options.method === 'POST') {
        posts.push({ path, options });
        d = latest(2);
        return reply({ ok: false, code: 'STALE' }, 409);
      }
      gets.push([path, options.method, options.cache]);
      return reply(path.endsWith('latest.json') ? d : inbox(d));
    },
  });
  const off = api.onBootstrap(state => notifications.push(state.status));
  assert.equal((await first(api)).status, 'empty');
  assert.equal(api.getState().latest.hasItems, false);
  d = latest(1);
  await api.onSseChanged({ type: 'direction_hub_changed', schema: 1, revision: 1, snapshotKey: d.key });
  assert.ok(api.isReady());
  assert.equal(api.getState().inbox.items[0].id, id);
  const draft = Object.freeze({ action: 'memo_add', targetId: id, text: '검토해 주세요' });
  await assert.rejects(api.postAction(draft), { code: 'STALE', status: 409 });
  off();
  assert.deepEqual(notifications, ['empty', 'ready', 'ready']);
  assert.equal(api.getState().latest.ownerRevision, 2);
  assert.deepEqual(gets, [0, 1, 2].flatMap(n => [
    ['/direction-hub/latest.json', 'GET', 'no-store'],
    [`/direction-hub/inbox.json?key=${latest(n).key}&page=0`, 'GET', 'no-store'],
  ]));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, '/direction-hub/action');
  assert.equal(posts[0].options.headers['X-Board-Token'], 'fixture');
  const { requestId, ...payload } = JSON.parse(posts[0].options.body);
  assert.match(requestId, /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
  assert.deepEqual(payload, { ...draft, expectedRevision: 1, expectedVersion: version });
});

test('late empty bootstrap cannot replace an SSE refresh that completed first', async () => {
  const old = Promise.withResolvers();
  const d = latest(1);
  let requests = 0;
  const api = boot('http:', { fetch(path) {
    if (++requests === 1) return old.promise;
    return reply(path.endsWith('latest.json') ? d : inbox(d));
  } });
  const seen = [];
  api.onBootstrap(state => seen.push(state.snapshotKey));
  await api.onSseChanged({ schema: 1, revision: 1, snapshotKey: d.key });
  old.resolve(reply(latest(0)));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, [d.key]);
  assert.equal(api.getState().latest.hasItems, true);
  assert.equal(requests, 3);
});

function archiveTransport({ initial, stale = false }) {
  const queries = [];
  let revision = 0;
  const api = boot('http:', { fetch(path) {
    if (path.endsWith('latest.json')) {
      revision++;
      if (initial && revision === 1) return initial.promise;
      return reply(latest(revision));
    }
    const page = inbox(latest(revision));
    if (path.includes('/inbox.json')) return reply(page);
    const query = new URL(path, 'http://localhost').searchParams.get('q');
    queries.push(query);
    if (stale && queries.length === 1) return reply({ code: 'STALE' }, 409);
    return reply({ ...page, kind: 'archive', items: [{ ...row, title: query }] });
  } });
  return { api, queries };
}

test('archive read waiting on obsolete bootstrap cannot claim a newer SSE snapshot', async () => {
  const initial = Promise.withResolvers();
  const { api, queries } = archiveTransport({ initial });
  const old = api.loadArchive({ q: 'old' });
  await api.onSseChanged({ type: 'direction_hub_changed', schema: 1, revision: 2, snapshotKey: latest(2).key });
  const current = await api.loadArchive({ q: 'new' });
  initial.resolve(reply(latest(1)));
  await assert.rejects(old, { code: 'SUPERSEDED' });
  assert.deepEqual(queries, ['new']);
  assert.equal(api.getState().archive, current);
});

test('stale retry keeps its old ownership when onBootstrap starts a newer archive query', async () => {
  const { api, queries } = archiveTransport({ stale: true });
  await first(api);
  const current = Promise.withResolvers();
  api.onBootstrap(state => {
    if (state.latest.ownerRevision === 2) current.resolve(api.loadArchive({ q: 'new' }));
  });
  const [old, fresh] = await Promise.allSettled([api.loadArchive({ q: 'old' }), current.promise]);
  assert.deepEqual(queries, ['old', 'new']);
  assert.equal(old.reason?.code, 'SUPERSEDED');
  assert.equal(fresh.status, 'fulfilled');
  assert.equal(api.getState().archive.items[0].title, 'new');
});

test('same-key SSE republishes descriptor permissions and coverage without a new owner revision', async t => {
  const store = openStore(tempDir(t, 'direction-metadata-').dir);
  const publish = readOnly => publishDirectionHubLocked(store, {
    inbox: [row], ownerRevision: 1, sourceCapturedAt: 1, coverage: { queue: readOnly ? 'partial' : 'ok' }, readOnly,
  }, { gen: 7, installedGen: null }).descriptor;
  let d = publish(false);
  const api = boot('http:', { fetch: path => reply(path.endsWith('latest.json') ? d : inbox(d)) });
  const before = await first(api);
  assert.equal(before.readOnly, false);
  assert.equal(before.latest.publishSeq, 1);
  d = publish(true);
  assert.equal(d.key, before.snapshotKey);
  assert.equal(d.ownerRevision, before.latest.ownerRevision);
  await api.onSseChanged({ type: 'direction_hub_changed', schema: 1, revision: d.ownerRevision, snapshotKey: d.key });
  const after = api.getState();
  assert.equal(after.latest.publishSeq, 2);
  assert.equal(after.latest.coverage.queue, 'partial');
  assert.equal(after.readOnly, true);
  await assert.rejects(api.postAction({ action: 'ack', targetId: id }), { code: 'READ_ONLY' });
});

test('HTTP refreshes stale reads and rejects wrong keys and detail identities before display', async () => {
  let d = latest(1);
  const paths = [];
  const api = boot('http:', { fetch(path) {
    paths.push(path);
    if (path.endsWith('latest.json')) return reply(d);
    if (path.includes('/inbox.json')) return reply(inbox(d));
    if (path.includes('/tracks.json')) return reply({ ...inbox(d), kind: 'tracks', key });
    if (path.includes('/detail/')) return reply({ ...inbox(d), kind: 'detail', id: 'dh_' + 'd'.repeat(32) });
    if (d.ownerRevision === 1) { d = latest(2); return reply({ code: 'STALE' }, 409); }
    return reply({ ...inbox(d), kind: 'archive' });
  } });
  await first(api);
  assert.equal((await api.loadArchive({ q: 'a&key=bad' })).key, latest(2).key);
  assert.equal(paths.at(-1), `/direction-hub/archive.json?key=${d.key}&page=0&q=a%26key%3Dbad`);
  await assert.rejects(api.loadArchive({ snapshotKey: latest(1).key }), { code: 'STALE' });
  await assert.rejects(api.loadTracks(), { code: 'INVALID_ARTIFACT' });
  await assert.rejects(api.loadDetail(id), { code: 'INVALID_ARTIFACT' });
  assert.equal(paths.at(-1), `/direction-hub/detail/${id}.json?key=${d.key}`);
  assert.equal(api.getState().detail, null);
});

test('hostile direction strings remain text and cannot become icons, classes, attributes or script links', () => {
  const ctx = createContext({});
  for (const name of ['icons', 'direction-ui']) script(ctx, name);
  const ui = ctx.BriefDirectionUI;
  for (const text of JSON.parse(source('./fixtures/direction-hub/hostile-strings.json'))) {
    assert.doesNotMatch(ui.esc(text), /[<>"'`]/);
    const html = ui.header(text, { description: text, coverage: { [text]: text } }) + ui.idPill(text) +
      ui.banner('degraded', text) + ui.statusBadge(text, text) + ui.projectDot(text) +
      ui.filterRow([{ value: text, label: text }], text, text);
    assert.ok(html.includes(ui.esc(text)));
    assert.doesNotMatch(html, /<\/?(?:script|img|textarea|!--)|<svg onload/i);
    const tags = html.match(/<[^>]+>/g).map(tag => tag.replace(/"[^"]*"/g, '""'));
    for (const tag of tags) assert.doesNotMatch(tag, /\son\w+=/i);
    assert.equal(ui.icon(text), '');
    assert.equal(ui.pagination({ kind: 'archive', page: 0, totalPages: 3, snapshotKey: text }), '');
  }
  for (const url of ['javascript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,x', 'file:///C:/owner',
    '//other', '/\\other', 'jAvAsCrIpT&colon;alert(1)', '"><img']) assert.equal(ui.safeHref(url), '');
  for (const url of ['#detail', '/p/demo', 'detail/123', 'http://example.org', 'https://example.org/?a=1&b=2']) {
    assert.equal(ui.safeHref(url), url);
  }
  const bar = ui.pagination({ kind: 'archive', page: 0, totalPages: 2, snapshotKey: key });
  assert.match(bar, new RegExp(`data-snapshot-key="${key}" disabled`));
  assert.match(bar, /data-dh-page="1"/);
});

test('direction icons are limited to the shipped 38-symbol PAGE_ICONS sprite', () => {
  const names = text => [...text.matchAll(/'([^']+)'/g)].map(match => match[1]);
  const sprite = names(source('../src/render.mjs').match(/const PAGE_ICONS = \[([^\]]+)\]/)[1]);
  const ui = source('../src/page/direction-ui.js');
  assert.equal(sprite.length, 38);
  assert.deepEqual(names(ui.match(/const icons = new Set\(\[([^\]]+)\]/)[1]), sprite);
  for (const [, name] of ui.matchAll(/\bicon\(['"]([^'"]+)/g)) assert.ok(sprite.includes(name), name);
  assert.doesNotMatch(ui, /[\p{Extended_Pictographic}✓↗]/u);
});

test('direction styles use only token colours and the 400–600 type ladder', () => {
  const css = source('../src/page/direction.css');
  assert.doesNotMatch(css, /#[\da-f]{3,8}\b|(?:rgb|hsl)a?\s*\(/i);
  assert.doesNotMatch(css, /font-weight\s*:\s*(?:[789]00|bold)/i);
  for (const [, value] of css.matchAll(/font-weight:\s*([^;]+)/g)) {
    assert.match(value, /^(?:[456]00|var\(--fw-(?:regular|medium|semibold)\))$/);
  }
});
