import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { text } from 'node:stream/consumers';
import { runInNewContext } from 'node:vm';
import { join, resolve } from 'node:path';
import { appendFileSync, cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tempDir } from './helpers/temp.mjs';
import { pageHtml } from '../src/render.mjs';
import { createBoardServer } from '../src/server.mjs';
import { openProjectHubStore } from '../src/project-hub/store.mjs';
import { createSyncBridge } from '../src/project-hub/sync-bridge.mjs';

const repo = resolve(import.meta.dirname, '..');
const vm = JSON.parse(readFileSync(join(repo, 'test/fixtures/view-model-board.json'), 'utf8'));
const options = { mode: 'server', token: 'b'.repeat(64), nonce: 'a'.repeat(22) + '==', projectHub: true };
const slug = 'memento-atlas';
const list = `/api/project-hub/projects/${slug}/items?`;
const actions = '/api/project-hub/actions';

test('private shell loads only the two nonced panel assets on first click, never in file/public mode', async () => {
  const shell = pageHtml(vm, 999999, options);
  assert.ok(Buffer.byteLength(shell) <= 1_050_000);
  assert.ok(Buffer.byteLength(pageHtml(vm, 7)) <= 1_050_000);
  for (const html of [pageHtml(vm, 7), pageHtml({ ...vm, publicMode: true }, 7, options),
    pageHtml(vm, 7, { ...options, projectHub: false })]) assert.doesNotMatch(html, /project-hub-panel/);
  const scripts = [...shell.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
  const assets = [], events = {};
  let opens = 0;
  const context = {
    BriefShell: { rail: () => '<div class="sh-destinations"></div>' },
    BriefIcons: { icon: () => '' }, window: { openProjectHub: () => ++opens },
    document: {
      currentScript: { nonce: options.nonce }, createElement: tag => ({ tag }),
      head: { append(node) { assets.push(node); node.onload(); } },
      addEventListener: (name, fn) => { events[name] = fn; }, querySelector: () => null,
    },
  };
  runInNewContext(scripts.at(-1)[1], context);
  assert.match(context.BriefShell.rail(vm, {}), /프로젝트 허브/);
  assert.doesNotMatch(context.BriefShell.rail(vm, { publicMode: true }), /프로젝트 허브/);
  assert.equal(assets.length, 0);
  const opener = { querySelector: () => ({}), setAttribute() {}, removeAttribute() {} };
  for (let i = 0; i < 2; i++) await events.click({ target: { closest: () => opener } });
  assert.deepEqual(assets.map(a => a.src || a.href).sort(), ['/project-hub-panel.css', '/project-hub-panel.mjs']);
  assert.ok(assets.every(a => a.nonce === options.nonce));
  assert.equal(opens, 2);
});

// Drive the panel's actual delegated handlers through the guarded HTTP routes; no browser dependency in CI.
async function fixture(t, expired = false) {
  const { dir, onDispose } = tempDir(t, 'ph-t6-ui-');
  const bridge = createSyncBridge();
  const store = openProjectHubStore({ rootDir: join(dir, 'db'), skipPreflight: true, syncBridge: bridge });
  const board = createBoardServer({
    portBase: 0, portCount: 1, token: options.token, getViewModel: () => ({ seq: 1 }),
    getPage: ({ nonce }) => pageHtml(vm, 7, { ...options, nonce }),
    projectHubStore: store, projectHubSyncBridge: bridge, getProjectHubAdcStatus: () => ({ expired }),
  });
  onDispose(async () => { await board.close(); await bridge.whenSyncIdle(); store.close(); });
  const { port } = await board.start();
  const origin = `http://127.0.0.1:${port}`;
  const requests = [];
  const send = async (path, payload) => {
    const headers = { 'Sec-Fetch-Site': 'same-origin', Origin: origin, 'Content-Type': 'application/json', 'X-Board-Token': options.token };
    const method = payload ? 'POST' : 'GET';
    const res = await new Promise((ok, fail) => {
      const req = request(origin + path, { method, headers, signal: AbortSignal.timeout(5000) }, ok);
      req.on('error', fail);
      req.end(payload ? JSON.stringify(payload) : undefined);
    });
    const result = JSON.parse(await text(res));
    requests.push({ method, path, payload, status: res.statusCode });
    if (res.statusCode !== 200) throw Object.assign(new Error(result.code), { status: res.statusCode });
    return result;
  };
  const dialog = {
    classList: { toggle() {} }, querySelector: () => ({ focus() {} }), querySelectorAll: () => [],
  };
  const ui = { icon: () => '', esc: s => s, statusBadge: (status, label) => label };
  const open = async () => (await import('../src/page/project-hub-panel.mjs')).mountPanel(dialog, ui, send);
  const click = (hub, index = 0) => {
    assert.match(dialog.innerHTML, new RegExp(`data-hub="${hub}"`));
    const row = { dataset: { row: index }, querySelector: () => ({ value: slug }) };
    return dialog.onclick({ target: { closest: () => ({ dataset: { hub }, closest: () => row }) } });
  };
  const seed = (title, projectSlug = slug) => store.createDraft({ projectSlug, kind: 'idea', title }).item;
  return { store, bridge, requests, dialog, seed, open, click };
}

test('promote memento-atlas, manually sync then relink 기타 작업 via the unclassified drawer', async t => {
  const { seed, bridge, store, open, click, requests, dialog } = await fixture(t);
  const a = seed('검색 개선'), b = seed('기타 작업', 'unclassified');
  bridge.registerSyncRuntime(async () => ({ ok: true }));
  bridge.setCloudSyncEnabled(true);
  await open();
  assert.match(dialog.innerHTML, /검색 개선/);
  await click('promote');
  assert.equal(store.getItem(a.id).status, 'active');
  await click('sync');
  assert.match(dialog.innerHTML, /동기화했습니다/);
  await click('unclassified');
  assert.match(dialog.innerHTML, /기타 작업/);
  assert.doesNotMatch(dialog.innerHTML, /value="unclassified"/);
  await click('relink');
  assert.equal(store.getItem(b.id).projectSlug, slug);
  await click('back');
  assert.match(dialog.innerHTML, /기타 작업/);
  assert.deepEqual(requests.filter(r => r.method === 'POST').map(r => [r.path, r.payload]), [
    [actions, { action: 'promote', id: a.id, expectedVersion: 1 }],
    ['/api/ledger/sync', {}],
    [actions, { action: 'relink', id: b.id, targetProjectSlug: slug, expectedVersion: 1 }],
  ]);
});

test('adc_expired and GAP_HOLD warn together but do not disable local promotion', async t => {
  const { seed, store, open, click, dialog } = await fixture(t, true);
  const a = seed('로컬 쓰기');
  store.setGapHold('dori-inbound-spool', 'test gap');
  await open();
  assert.match(dialog.innerHTML, /role="alert"[^]*adc_expired[^]*GAP_HOLD/);
  await click('promote');
  assert.equal(store.getItem(a.id).status, 'active');
  assert.match(dialog.innerHTML, /승격했습니다/);
});

test('409 refetches visible item version and never retries a stale write', async t => {
  const { seed, store, open, click, requests, dialog } = await fixture(t);
  const a = seed('경합');
  await open();
  store.holdItem(a.id, { expectedVersion: 1 });
  await click('promote');
  assert.deepEqual(requests.filter(r => r.method === 'POST').map(r => r.status), [409]);
  assert.equal(requests.filter(r => r.path.startsWith(list)).length, 2);
  assert.match(dialog.innerHTML, /덮어쓰지 않았습니다[^]*보류[^]*버전 2/);
  assert.equal(store.getItem(a.id).status, 'held');
});

test('cursor navigation reaches older items and returns to the first page', async t => {
  const { seed, open, click, requests, dialog } = await fixture(t);
  for (let n = 0; n < 11; n++) seed(`검토 ${n}번`);
  await open();
  const first = dialog.innerHTML;
  await click('next');
  assert.match(requests.at(-1).path, /cursor=.+&limit=10/);
  assert.equal(dialog.innerHTML.match(/<article /g).length, 1);
  await click('prev');
  assert.equal(dialog.innerHTML, first);
});

test('oversized server shell fails closed before old dist is replaced', t => {
  const { dir } = tempDir(t, 'ph-t6-overflow-');
  for (const name of ['assets', 'src', 'scripts', 'test/fixtures', 'extension.mjs', 'package.json']) {
    cpSync(join(repo, name), join(dir, name), { recursive: true });
  }
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist/previous'), 'keep');
  const padding = 1_050_001 - Buffer.byteLength(pageHtml(vm, 999999, options));
  appendFileSync(join(dir, 'src/page/page.css'), ' '.repeat(padding));
  const result = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /server HTML shell 1050001 B exceeds 1050000 B/);
  assert.equal(readFileSync(join(dir, 'dist/previous'), 'utf8'), 'keep');
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('.dist-')), []);
});
