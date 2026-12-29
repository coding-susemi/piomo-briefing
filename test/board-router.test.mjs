import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as server from '../src/board-routes.mjs';
import { buildProjectModel } from '../src/project-model.mjs';
import { projectPublication } from '../src/project-publication.mjs';
import fixture from './fixtures/overhaul-6-projects.json' with { type: 'json' };

const old = fixture.reports[2], latest = fixture.reports[3], pinId = fixture.feedback[0].pins[0].pinId;
const project = `/p/${old.projectId}`, report = `${project}/r/${old.reportId}/v/`;
const decision = fixture.decisions[0], lookupId = '0123ABCJKXYZ';
const script = name => new vm.Script(readFileSync(new URL(`../src/page/${name}.js`, import.meta.url), 'utf8'), { filename: name });
const grammar = script('board-router');
const plain = x => structuredClone(x);

function browser(protocol = 'https:') {
  const listeners = {}, entries = [], location = { protocol, hash: '', pathname: '/' };
  function update(path) {
    if (!path) return;
    if (protocol === 'file:' && !path.startsWith('#')) throw new DOMException('path change', 'SecurityError');
    if (path.startsWith('#')) location.hash = path;
    else { location.pathname = path; location.hash = ''; }
  }
  function fire(name, event) { return Promise.all((listeners[name] || []).map(fn => fn(event))); }
  const history = {
    get state() { return entries.at(-1)?.state; },
    pushState(state, _, path) { update(path); entries.push({ state: plain(state), path: path || entries.at(-1)?.path }); },
    replaceState(state, _, path) { update(path); entries.splice(-1, 1, { state: plain(state), path: path || entries.at(-1)?.path }); },
    async back() {
      const last = entries.pop();
      update(entries.at(-1).path);
      await fire('popstate', { state: this.state });
      if (last.path !== entries.at(-1).path && protocol === 'file:') await fire('hashchange', {});
    },
  };
  const document = { getElementById(id) { return { focus() { document.activeElement = { id }; } }; } };
  const ctx = vm.createContext({ location, history, document, AbortController, AbortSignal,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); } });
  grammar.runInContext(ctx);
  const key = 'w:w2:t301';
  const model = { ...buildProjectModel(plain(fixture)), gen: fixture.gen, snapshotKey: 'a'.repeat(64) };
  const ui = { expanded: {}, members: { [old.sourceSessionId]: { key }, [latest.sourceSessionId]: { key } },
    tabs: [key], shown: { [key]: latest.sourceSessionId }, follow: { [key]: true }, sub: {}, filter: 'blocked' };
  const state = { model, ui };
  const main = { scrollTop: 0, querySelector(selector) { return { focus() { main.focused = selector; } }; } };
  const api = ctx.BriefBoardRouter;
  return { state, ui, main, ctx, api, key, entries, fire, listeners, create: opts => api.create({ state, main, ...opts }) };
}

test('classic route parser, validator and formatter agree with board-routes in both modes', () => {
  const { api } = browser();
  assert.equal(api.LOOKUP_ID.source, server.LOOKUP_ID.source);
  const valid = [project, report + 1, `${report}2/pin/${pinId}`, `/pin/${pinId}`, `/decision/${decision.decisionRef}`,
    `/p/${decision.projectId}/decision/${decision.decisionRef}`, '/office', `/l/${lookupId}`, report + Number.MAX_SAFE_INTEGER];
  for (const value of valid) {
    const route = server.parseBoardRoute(value);
    assert.ok(route);
    for (const prefix of ['', '#', '/#']) assert.deepEqual(plain(api.parseBoardRoute(prefix + value)), route);
    for (const hash of [true, false]) assert.equal(api.formatBoardRoute(route, { hash }), server.formatBoardRoute(route, { hash }));
    for (const bad of [{ ...route, other: true }, Object.create(route), { ...route, rev: '2' }]) {
      assert.throws(() => api.formatBoardRoute(bad), { code: 'BAD_ROUTE', status: 400 });
    }
  }
  for (const value of ['#office', null, 42, '/p/name', '/p/sess-vl-closed', '/p/' + 'a'.repeat(257), '#/office/',
    '/decision/101', `${report}0`, `${report}01`, `${report}9007199254740992`, project.toUpperCase(), project + '?token=x',
    project + '/../office', project.replace('prj_', '%70rj_'), '/l/0123ABCJKXYI', `${project}/r/vl-compare/v/1`]) {
    assert.deepEqual(plain(api.parseBoardRoute(value)), server.parseBoardRoute(value));
  }
});

test('shared dispatcher handles catalogue entries and canonical hash traversals exactly once', async () => {
  const env = browser('file:');
  const { ctx, ui, state, listeners, fire, main } = env;
  const renders = [];
  script('roadmap-navigation').runInContext(ctx);
  state.model.roadmaps = [{ roadmapId: 'plans-A' }];
  ctx.BriefRoadmapNavigation.bind({ addEventListener() {} }, { state, render() { renders.push(ui.catalogueSelected); } }, main);
  env.create({ render() { renders.push(ui.projectId); } });
  assert.equal(listeners.popstate.length, 1);
  assert.equal(listeners.hashchange.length, 1);
  ctx.location.hash = '#' + project;
  await fire('popstate', { state: { briefingCatalogue: true, roadmap: 'plans-A' } });
  await fire('hashchange', {});
  assert.deepEqual(renders, ['plans-A']);
  assert.equal(ui.view, 'plans');
  await fire('popstate', { state: { briefingBoard: true } });
  await fire('hashchange', {});
  assert.deepEqual(renders, ['plans-A', old.projectId]);
  ctx.location.hash = '#office';
  await fire('hashchange', {});
  assert.equal(ui.view, 'office');
  await fire('popstate', { state: { briefingCatalogue: true, roadmap: null } });
  assert.equal(ui.view, 'plans');
  assert.equal(ui.catalogueSelected, null);
});

test('file snapshot selects original session, never fetches or changes its path; denied fragment writes fall back to hash', async () => {
  const { ui, key, ctx, create, entries } = browser('file:');
  let calls = 0;
  ctx.fetch = () => { calls++; };
  const router = create();
  assert.equal((await router.navigate(report + 1)).ok, true);
  assert.equal(entries[0].path, '#' + report + 1);
  assert.deepEqual([ui.view, ui.hubTab], ['project', 'compare']);
  assert.equal(ui.shown[key], old.sourceSessionId);
  assert.equal(ui.follow[key], undefined);
  assert.equal(ui.reportVersion.rev, 1);
  assert.equal(ui.reportVersion.readOnly, true);
  assert.equal((await router.jump(lookupId)).code, 'LOOPBACK_UNREACHABLE');
  ctx.history.pushState = () => { throw new DOMException('file', 'SecurityError'); };
  await router.navigate(project);
  assert.equal(ctx.location.hash, '#' + project);
  assert.equal((await router.navigate(report + 99)).code, 404);
  assert.equal(calls, 0);
});

test('folded load sees expanded source, never the newer tab session; focus and filter restore on Back from Memento', async () => {
  const { ui, key, ctx, main, create, entries } = browser();
  main.scrollTop = 73;
  ctx.document.activeElement = { id: 'from-home' };
  const renderer = [];
  const router = create({
    loadDetail(ticket) {
      assert.equal(ui.expanded[`project:${old.projectId}`], true);
      assert.equal(ui.expanded[`session:${old.sourceSessionId}`], true);
      assert.equal(ui.sub[old.sourceSessionId], 'rep');
      assert.equal(ui.shown[key], old.sourceSessionId);
      assert.equal(ui.follow[key], undefined);
      return { ...ticket, ...old, payload: { ...old.payload, pins: [pinId] } };
    },
    render() { renderer.push(ui.reportVersion.rev); },
  });
  const path = `${report}1/pin/${pinId}`;
  await router.navigate(path);
  assert.equal(entries[0].path, path);
  assert.equal(ui.filter, 'all');
  assert.equal(ui.returnContext.filter, 'blocked');
  assert.equal(ui.returnContext.scrollTop, 73);
  assert.equal(ui.returnContext.focus, 'from-home');
  assert.ok(main.focused.includes(pinId));
  main.scrollTop = 417;
  ctx.document.activeElement = { id: 'ph-pin-0' };
  ui.hubTab = 'compare';
  router.remember();
  ctx.history.pushState({}, '', '/memento');
  main.scrollTop = 0;
  ctx.document.activeElement = null;
  Object.assign(ui, { view: 'memento', reportVersion: null, focusPinId: null, hubTab: 'knowledge', sub: {} });
  await ctx.history.back();
  assert.deepEqual(renderer, [1, 1]);
  assert.equal(ui.hubTab, 'compare');
  assert.equal(ui.focusPinId, pinId);
  assert.equal(ui.sub[old.sourceSessionId], 'rep');
  assert.equal(ui.reportVersion.rev, 1);
  assert.equal(main.scrollTop, 417);
  assert.equal(ctx.document.activeElement.id, 'ph-pin-0');
});

test('standalone pin and decision references resolve exact projects and source sessions', async () => {
  const { ui, main, create } = browser('file:');
  const router = create();
  await router.navigate(`/pin/${pinId}`);
  assert.deepEqual([ui.view, ui.hubTab], ['project', 'feedback']);
  assert.equal(ui.sourceSessionId, latest.sourceSessionId);
  assert.equal(ui.reportVersion.rev, 2);
  assert.equal(ui.focusPinId, pinId);
  await router.navigate(`/decision/${decision.decisionRef}`);
  assert.deepEqual([ui.view, ui.hubTab, ui.reportVersion, ui.focusPinId], ['project', 'decisions', null, null]);
  assert.equal(ui.projectId, decision.projectId);
  assert.equal(ui.sub[decision.sessionId], 'dec');
  assert.equal(ui.decisionRef, decision.decisionRef);
  assert.ok(main.focused.includes(`dec/${decision.id}`));
  assert.equal((await router.navigate(`${project}/decision/${decision.decisionRef}`)).code, 404);
});

test('history restores the exact same-project tab but cannot carry a pin or decision into another project', async () => {
  const { create, ui, ctx, fire } = browser('file:');
  const router = create();
  await router.navigate(`${report}2/pin/${pinId}`);
  assert.deepEqual([ui.view, ui.hubTab], ['project', 'feedback']);
  ui.hubTab = 'knowledge';
  await router.navigate(project);
  await ctx.history.back();
  assert.deepEqual([ui.hubTab, ui.focusPinId, ui.reportVersion.rev], ['knowledge', pinId, 2]);
  const saved = ctx.history.state;
  await router.navigate(`/decision/${decision.decisionRef}`);
  ctx.location.hash = `#/p/${decision.projectId}`;
  await fire('popstate', { state: saved });
  assert.deepEqual([ui.hubTab, ui.reportVersion, ui.focusPinId, ui.decisionRef], ['roadmap', null, null, null]);
});

test('opening a raw file fragment with no board history state preserves context across Memento', async () => {
  const { create, ctx, main, ui } = browser('file:');
  const router = create();
  ctx.history.pushState(null, '', `#${report}2/pin/${pinId}`);
  await router.handleLocation();
  main.scrollTop = 234;
  ctx.document.activeElement = { id: 'direct-pin' };
  router.remember();
  ctx.history.pushState({}, '', '#memento');
  ui.view = 'memento';
  main.scrollTop = 0;
  ctx.document.activeElement = null;
  await ctx.history.back();
  assert.equal(main.scrollTop, 234);
  assert.equal(ctx.document.activeElement.id, 'direct-pin');
  assert.equal(ui.reportVersion.rev, 2);
  assert.equal(ui.focusPinId, pinId);
});

test('all five reply keys and original source are mandatory; no late response can republish an abandoned ticket', async () => {
  for (const field of ['gen', 'snapshotKey', 'navEpoch', 'reportId', 'rev', 'sourceSessionId']) {
    const { create, entries } = browser();
    const router = create({ loadDetail: t => ({ ...t, ...old, [field]: 'wrong' }) });
    assert.equal((await router.navigate(report + 1)).ignored, true, field);
    assert.deepEqual(entries, []);
  }
  const { create, ui, state } = browser();
  const gates = [], renders = [];
  const router = create({ loadDetail(ticket) { const gate = Promise.withResolvers(); gates.push({ ticket, ...gate }); return gate.promise; },
    render() { renders.push(ui.reportVersion.rev); } });
  const first = router.navigate(report + 1), second = router.navigate(report + 2);
  assert.equal(gates[0].ticket.signal.aborted, true);
  gates[1].resolve({ ...gates[1].ticket, ...latest });
  await second;
  gates[0].resolve({ ...gates[0].ticket, ...old });
  assert.equal((await first).ignored, true);
  gates[1].resolve({ ...gates[1].ticket, ...latest });
  assert.deepEqual(renders, [2]);
  const stale = router.navigate(report + 1);
  state.model.gen++;
  gates[2].resolve({ ...gates[2].ticket, ...old });
  assert.equal((await stale).ignored, true);
  assert.equal(ui.reportVersion.rev, 2);
  assert.equal(ui.sourceSessionId, latest.sourceSessionId);
  assert.deepEqual(renders, [2]);
});

test('published detail requires exact generation, key and project identity before opening', async () => {
  const { create, state, ui } = browser();
  const publication = projectPublication({ gen: fixture.gen, projectModel: state.model });
  state.model = { gen: fixture.gen, ...publication.model, projectModel: undefined };
  const key = state.model.projectCatalogue.key;
  const file = `project-data/${key}/detail-${old.projectId}.json`;
  const detail = JSON.parse(publication.artifacts.find(([name]) => name === file)[1]);
  const paths = [];
  const router = create({ fetcher(url) { paths.push(url); return Response.json(detail); } });
  assert.equal((await router.navigate(project)).ok, true);
  assert.equal(ui.projectDetail.name, detail.items[0].name);
  assert.deepEqual(paths, ['/' + file]);
  detail.key = 'wrong';
  assert.equal((await router.navigate(project)).ignored, true);
});

function catalogue(key) {
  return { gen: fixture.gen, snapshotKey: key, projectCatalogue: { key, gen: fixture.gen } };
}
function detail(key) {
  return { schema: 1, gen: fixture.gen, key, kind: 'detail', id: old.projectId, items: [{ projectId: old.projectId }] };
}

test('a rotated detail URL retries once in the original navigation and pushes only the current project', async () => {
  const { create, state, entries, ui } = browser();
  const first = state.model.snapshotKey, next = 'b'.repeat(64), paths = [];
  state.model = catalogue(first);
  const router = create({ fetcher(url) {
    paths.push(url);
    if (paths.length === 1) {
      router.applySnapshot(catalogue(next));
      return new Response(null, { status: 404 });
    }
    return Response.json(detail(next));
  } });
  const pending = router.navigate(project), epoch = router.navEpoch;
  assert.equal((await pending).ok, true);
  assert.equal(router.navEpoch, epoch);
  assert.deepEqual(paths, [first, next].map(key => `/project-data/${key}/detail-${old.projectId}.json`));
  assert.deepEqual(entries.map(e => e.path), [project]);
  assert.deepEqual([ui.view, ui.hubTab, ui.projectDetail.projectId], ['project', 'roadmap', old.projectId]);
});

test('two rotations while loading a report restore the prior view and report one stale snapshot', async () => {
  const { create, state, entries, ui, key } = browser();
  const errors = [], tickets = [];
  Object.assign(ui, { view: 'plans', hubTab: 'knowledge' });
  const router = create({ onError: e => errors.push(e), loadDetail(ticket) {
    tickets.push([ticket.navEpoch, ticket.snapshotKey]);
    if (tickets.length <= 2) router.applySnapshot({ ...state.model, snapshotKey: 'bc'[tickets.length - 1].repeat(64) });
    return { ...ticket, ...old };
  } });
  const result = await router.navigate(report + 1);
  assert.equal(result.code, 'STALE_SNAPSHOT');
  assert.deepEqual(errors, [result]);
  assert.match(result.message, /[가-힣]/);
  assert.deepEqual(tickets, ['a', 'b'].map(c => [router.navEpoch, c.repeat(64)]));
  assert.deepEqual([ui.view, ui.hubTab, ui.shown[key], ui.follow[key]], ['plans', 'knowledge', latest.sourceSessionId, true]);
  assert.deepEqual(entries, []);
});

test('active detail errors and mismatched generations notify once without replacing the prior view', async () => {
  for (const code of [403, 404, 'STALE_SNAPSHOT']) {
    const { create, state, ui, entries } = browser();
    const errors = [];
    let reads = 0;
    ui.view = 'plans';
    state.model = catalogue(state.model.snapshotKey);
    const router = create({ onError: e => errors.push(e), fetcher() {
      reads++;
      return code === 'STALE_SNAPSHOT' ? Response.json({ ...detail(state.model.snapshotKey), gen: fixture.gen + 1 })
        : Response.json({ message: 'secret' }, { status: code });
    } });
    const result = await router.navigate(project);
    assert.equal(result.code, code);
    assert.deepEqual(errors, [result]);
    assert.match(result.message, /[가-힣]/);
    assert.doesNotMatch(result.message, /secret|prj_|\/project-data/);
    assert.deepEqual([ui.view, reads, entries.length], ['plans', 1, 0]);
  }
});

test('a same-snapshot refresh keeps an unscoped decision on a later index page reachable', async () => {
  const { create, state, ui, entries } = browser();
  const { snapshotKey: key, details } = state.model;
  const id = decision.projectId, path = `/decision/${decision.decisionRef}`;
  const snapshot = { ...catalogue(key), projects: [{ projectId: old.projectId }],
    projectCatalogue: { key, gen: fixture.gen, indexPages: 2, total: 2 } };
  const router = create({ enabled: () => true, fetcher(url, { signal }) {
    if (url.endsWith('/index-1.json')) return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      setImmediate(() => resolve(Response.json({ schema: 1, gen: fixture.gen, key, kind: 'index', id: '1', items: [{ projectId: id }] })));
    });
    if (url.endsWith(`/detail-${id}.json`)) return Response.json({ ...detail(key), id, items: [details[id]] });
    return Response.json(detail(key));
  } });
  router.applySnapshot(snapshot);
  const pending = router.navigate(path);
  router.applySnapshot(plain(snapshot));
  const result = await pending;
  assert.equal(result.ok, true, `decision navigation failed: ${result.code}`);
  assert.deepEqual([ui.projectId, ui.decisionRef, ui.hubTab, entries.map(e => e.path)], [id, decision.decisionRef, 'decisions', [path]]);
});

test('a rotated index resolves the decision against the replacement catalogue, not the aborted page', async () => {
  const { create, state, ui, entries } = browser();
  const gate = Promise.withResolvers(), next = 'b'.repeat(64), id = decision.projectId;
  const item = state.model.details[id];
  const router = create({ enabled: () => true, fetcher(url) {
    if (url.includes('/index-')) return gate.promise;
    return Response.json({ ...detail(next), id, items: [item] });
  } });
  const initial = catalogue(state.model.snapshotKey);
  router.applySnapshot({ ...initial, projects: [], projectCatalogue: { ...initial.projectCatalogue, indexPages: 2, total: 1 } });
  const pending = router.navigate(`/decision/${decision.decisionRef}`);
  router.applySnapshot({ ...catalogue(next), projects: [{ projectId: id }] });
  gate.resolve(new Response(null, { status: 404 }));
  assert.equal((await pending).ok, true);
  assert.deepEqual([ui.projectId, ui.decisionRef, entries.length], [id, decision.decisionRef, 1]);
});

test('an SSE refresh during a report read leaves the replacement detail and revision to that navigation', async () => {
  const { create, state, ui, entries } = browser();
  const next = 'b'.repeat(64), item = state.model.details[old.projectId], reads = [];
  const router = create({ enabled: () => true, fetcher(url) {
    reads.push(url);
    if (reads.length === 1) router.applySnapshot(catalogue(next));
    if (url.startsWith('/project-data/')) return Response.json({ ...detail(next), items: [item] });
    return Response.json({ ok: true, ...old, payload: { title: reads.length === 1 ? 'stale' : 'current' } });
  } });
  await router.navigate(project);
  await router.navigate(report + 1);
  const path = `/board/report/${old.reportId}/v/1.json`;
  assert.deepEqual(reads, [path, `/project-data/${next}/detail-${old.projectId}.json`, path]);
  assert.deepEqual([ui.view, ui.hubTab, ui.reportVersion.payload.title], ['project', 'compare', 'current']);
  assert.equal(ui.projectDetail.name, item.name);
  assert.deepEqual(entries.map(e => e.path), [project, report + 1]);
});

test('supersession, cancellation or generation change wins over a simultaneous key rotation', async () => {
  for (const stop of ['navigate', 'cancel', 'generation']) {
    const { create, state, entries } = browser();
    const gate = Promise.withResolvers(), errors = [];
    let reads = 0;
    const router = create({ onError: e => errors.push(e), fetcher() { reads++; return gate.promise; } });
    const pending = router.navigate(report + 1);
    router.applySnapshot({ ...state.model, snapshotKey: 'b'.repeat(64), gen: fixture.gen + Number(stop === 'generation') });
    if (stop === 'navigate') await router.navigate(project);
    if (stop === 'cancel') router.cancel();
    gate.resolve(new Response(null, { status: 403 }));
    assert.equal((await pending).ignored, true);
    assert.deepEqual([errors, reads, entries.map(e => e.path)], [[], 1, stop === 'navigate' ? [project] : []]);
  }
});

test('offline navigation never opens a project inherited from the detail prototype', async () => {
  const { create, state, entries } = browser('file:');
  state.model.details = Object.create(state.model.details);
  assert.equal((await create().navigate(project)).code, 404);
  assert.deepEqual(entries, []);
});

test('non-object offline detail callbacks return 404 without navigating', async () => {
  const { create, state, entries, ctx } = browser('file:');
  state.model = { projectCatalogue: projectPublication({ gen: fixture.gen, projectModel: state.model }).descriptor };
  Object.assign(ctx, { setTimeout, clearTimeout });
  ctx.document.createElement = () => ({ addEventListener() {}, remove() {} });
  const router = create();
  for (const body of [null, 'invalid']) {
    ctx.BriefRoadmapData = { projectScript(script) {
      ctx.document.currentScript = script;
      ctx.__briefProject(body);
    } };
    assert.equal((await router.navigate(project)).code, 404);
  }
  assert.deepEqual(entries, []);
});

test('catalogue-only generations preserve offline detail on refresh but invalidate it on change', () => {
  const { create, state } = browser('file:');
  const { details, snapshotKey: key, gen } = state.model;
  state.model = { details, projectCatalogue: { key, gen } };
  const router = create();
  router.applySnapshot({ projectCatalogue: { key, gen } });
  assert.equal(state.model.details, details);
  router.applySnapshot({ projectCatalogue: { key, gen: gen + 1 } });
  assert.equal(state.model.details, undefined);
});

test('a pin recorded against r2 cannot focus r1 or survive a deletion', async () => {
  const { state, create, ui } = browser('file:');
  const router = create();
  assert.equal((await router.navigate(`${report}1/pin/${pinId}`)).code, 404);
  assert.equal(ui.focusPinId, undefined);
  const detail = state.model.details[old.projectId];
  detail.feedback = [{ ...detail.feedback[0], deletedAt: fixture.now }];
  assert.equal((await router.navigate(`/pin/${pinId}`)).code, 410);
});

test('a live snapshot may update the latest action but cannot replace the historical payload', async () => {
  const { create, ui, state } = browser();
  const requests = [];
  const router = create({ fetcher: async url => { requests.push(url); return Response.json({ ok: true, ...old, readOnly: false }); } });
  await router.navigate(report + 1);
  const fresh = plain(state.model);
  const revision = fresh.details[old.projectId].reports[0].revisions.find(v => v.rev === 1);
  Object.assign(revision, { latestRev: 3, payload: { title: 'changed by SSE' } });
  router.applySnapshot(fresh);
  assert.equal(ui.reportVersion.rev, 1);
  assert.equal(ui.reportVersion.payload.title, old.payload.title);
  assert.equal(ui.reportVersion.readOnly, true);
  assert.equal(ui.reportVersion.latestRev, 3);
  const group = fresh.details[old.projectId].reports[0];
  group.revisions = [{ ...latest, rev: 4, latestRev: 4 }];
  group.latestRev = 4;
  router.applySnapshot(fresh);
  assert.equal(ui.reportVersion.latestRev, 4, 'new heads survive pruning the viewed revision');
  assert.equal(ui.reportVersion.payload.title, old.payload.title);
  group.latestRev = 2;
  group.revisions = [{ ...latest, latestRev: 2 }];
  router.applySnapshot(fresh);
  assert.equal(ui.reportVersion.latestRev, 4, 'an old snapshot cannot lower the observed head');
  assert.deepEqual(requests, [`/board/report/${old.reportId}/v/1.json`]);
  await router.navigate(report + 1);
  assert.equal(ui.reportVersion.latestRev, 4, 'a stale reread cannot lower the observed head either');
  assert.equal(ui.reportVersion.readOnly, true);
});

test('an image without a digest cannot associate an unrelated revision with a feedback pin', async () => {
  const { create, state, ui } = browser('file:');
  const detail = state.model.details[old.projectId];
  delete detail.feedback[0].image.sha256;
  delete detail.reports[0].revisions[0].payload.images[0].sha256;
  assert.equal((await create().navigate(`/pin/${pinId}`)).ok, true);
  assert.equal(ui.reportVersion, null);
  assert.equal(ui.sourceSessionId, detail.feedback[0].sessionId);
});

test('explicit jump rejects malformed/IME input, validates lookup envelope and rechecks scope before resolution', async () => {
  const { create, entries } = browser();
  const requests = [];
  const fetcher = url => { requests.push(url); return Response.json({ ok: true, lookupId, path: project }); };
  const router = create({ fetcher });
  assert.equal((await router.jump(lookupId, { isComposing: true })).ignored, true);
  for (const bad of ['123', '0123ABCJKXYI', lookupId + ' ', lookupId.toLowerCase()]) assert.equal((await router.jump(bad)).code, 'BAD_LOOKUP');
  assert.equal((await router.navigate('/secret%2fprivate')).code, 'BAD_ROUTE');
  assert.deepEqual(requests, []);
  assert.equal((await router.jump(lookupId)).ok, true);
  assert.deepEqual(requests, [`/board/resolve/${lookupId}.json`]);
  assert.equal(entries[0].path, project);
  const denied = create({ canRead: route => route.kind === 'lookup', fetcher });
  assert.equal((await denied.jump(lookupId)).code, 403);
  assert.equal((await denied.navigate(report + 1)).code, 403);
  assert.equal(entries.length, 1);
});

test('403/404/410 and offline errors never repeat a path, token, target or raw error', async () => {
  const { create, entries } = browser();
  const messages = new Set();
  for (const status of [403, 404, 410]) {
    const router = create({ fetcher: () => Response.json({ ok: false, code: 'secret' }, { status }) });
    const result = await router.jump(lookupId);
    assert.equal(result.code, status);
    assert.doesNotMatch(result.message, /secret|prj_|0123ABCJKXYZ|\/board/);
    messages.add(result.message);
  }
  assert.equal(messages.size, 1);
  const result = await create({ fetcher() { throw new Error('secret'); } }).jump(lookupId);
  assert.equal(result.code, 'LOOPBACK_UNREACHABLE');
  assert.match(result.message, /데스크톱 상황판/);
  assert.deepEqual(entries, []);
});
