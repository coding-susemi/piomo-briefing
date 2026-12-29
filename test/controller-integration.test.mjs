import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { makeController, memoryStorage } from './fixtures/controller-dom.mjs';
import { buildViewModel, pageHtml } from '../src/render.mjs';

const session = patch => ({ id: 's1', title: 'Test', alive: true, briefSeq: 1, status: 'in_progress',
  changes: [{ text: 'same row', truth: 'reported', applied: 'none', evidence: 'C:/project/evidence.txt' }],
  done: [{ text: 'done row', truth: 'reported', applied: 'none' }], notes: [], decisions: [], answerKinds: ['annotation'], ...patch });
const model = (seq, s = session(), extra = {}) => ({ seq, generatedAt: 0, sessions: [s], ...extra });
const note = { blocks: ['change/1/0'], sub: 'ov', text: 'same row', snip: 'same row', intent: '고쳐줘', comment: 'fix', paths: ['C:/project/evidence.txt'] };
const flush = () => new Promise(resolve => setImmediate(resolve));
const projectModules = ['icons', 'view', 'board-router', 'project-hub', 'convo-view', 'shell', 'annotate',
  'feedback-view', 'feedback-compose', 'lesson-inbox'];
const projectId = 'prj_11111111-1111-4111-8111-111111111111';
const projectSnapshot = seq => model(seq, session(), { flags: { projectHub: true }, projects: [{ projectId, name: 'Watch' }] });
test('blocked preferences keep migration in memory across SSE; a user action before the first project wins', () => {
  for (const early of [false, true]) {
    const localStorage = memoryStorage();
    localStorage.setItem('omo-briefing.ui.v2', JSON.stringify({ view: 'conv', active: 's1', tabs: ['s1'], theme: 'dark' }));
    localStorage.setItem = () => { throw new Error('blocked'); };
    const e = makeController({ modules: projectModules, abort: true, localStorage, configure(ctx) { ctx.location.pathname = '/'; } });
    if (early) {
      e.page.receive(model(1));
      e.page.open('s1', 'ov');
    }
    e.page.receive(projectSnapshot(2));
    e.page.apply();
    assert.equal(e.page.state.ui.view, early ? 'conv' : 'home');
    assert.equal(e.page.state.ui.uiGen, 'ab-hybrid-v1');
    e.page.open('s1', 'ov');
    e.sources[0].emit('data', projectSnapshot(3));
    e.page.apply();
    assert.equal(e.page.state.seq, 3);
    assert.equal(e.page.state.ui.active, 's1');
    assert.equal(e.page.state.ui.theme, 'dark');
  }
});
async function openHub(extra, flags = {}) {
  const key = 'a'.repeat(64);
  const e = makeController({ modules: projectModules, abort: true, configure(ctx) {
    ctx.location.pathname = '/';
    ctx.history = { replaceState() {}, pushState() {} };
  } });
  const snapshot = { ...projectSnapshot(1), gen: 1, projectCatalogue: { key, indexPages: 1, total: 1 },
    flags: { projectHub: true, ...flags } };
  e.page.receive(snapshot);
  click(e, 'a[data-project-row]');
  const read = e.fetches.at(-1);
  assert.equal(read.url, `/project-data/${key}/detail-${projectId}.json`);
  const project = { ...snapshot.projects[0], assigneeSessionId: 's1', sessions: snapshot.sessions, ...extra };
  read.resolve(Response.json({ schema: 1, key, gen: 1, kind: 'detail', id: projectId, items: [project] }));
  await flush();
  assert.deepEqual(e.errors, []);
  // The miniature DOM matches quoted attribute values; both live modules query [role=status].
  for (const host of e.byId.main.querySelectorAll('[data-feedback-view],[data-lesson-inbox]')) {
    const select = host.querySelector.bind(host);
    host.querySelector = selector => select(selector.replace('[role=status]', '[role="status"]'));
  }
  return e;
}

test('live feedback compares authorized image hashes, preserves the composer on refresh and aborts reads on tab change', async () => {
  const reportId = 'a1111111-1111-4111-8111-111111111111';
  const image = { rev: 2, sha256: 'c'.repeat(64), w: 1440, h: 900 };
  const current = { projectId, reportId, feedbackId: '22222222-2222-4222-8222-222222222222', image, revision: 1,
    pins: [{ pinId: '33333333-3333-4333-8333-333333333333', text: 'pin', x: 0.2, y: 0.4, status: 'queued', receipt: {} }] };
  const old = { ...current, feedbackId: '44444444-4444-4444-8444-444444444444', image: { ...image, sha256: 'd'.repeat(64) } };
  const reports = [{ reportId, revisions: [{ reportId, rev: 2, latestRev: 2, payload: { images: [image] } }] }];
  const e = await openHub({ reports, comparison: { after: image }, feedback: [old, current] }, { visualFeedbackWrite: true });
  assert.equal(e.byId.main.querySelector('.fb-compose'), null);
  click(e, '[data-hub-tab="feedback"]');
  const editor = e.byId.main.querySelector('[data-hub-feedback] .fb-compose');
  assert.ok(editor);
  const read = e.fetches.find(r => r.url === `/feedback/${old.feedbackId}.json`);
  read.resolve(Response.json(old));
  await flush();
  assert.match(e.byId.main.querySelector('.fb-view').textContent, /현재판 · 분리됨/);
  assert.ok(e.fetches.some(r => r.url === `/feedback/${current.feedbackId}/image/${image.sha256}`));
  e.sources[0].emit('data', { ...e.page.state.model, seq: 2 });
  e.page.apply();
  assert.equal(e.page.state.seq, 2);
  assert.equal(e.byId.main.querySelector('.fb-compose'), editor);
  click(e, '[data-hub-tab="roadmap"]');
  assert.ok(read.opts.signal.aborted);
  assert.deepEqual(e.errors, []);
});

test('Memento respects candidate permissions and degrades a forbidden action to read only', async () => {
  const e = await openHub({}, { lessonCandidates: true, lessonPromotion: true });
  click(e, '[data-hub-tab="memento"]');
  const inbox = e.byId.main.querySelector('[data-lesson-inbox]');
  assert.ok(inbox.querySelector('.lesson-inbox'));
  const candidateId = '33333333-3333-4333-8333-333333333333';
  const candidates = { items: [{ candidateId, state: 'candidate' }], safetyHalted: false, mode: 'owner_handoff' };
  for (const r of e.fetches.filter(r => r.url.startsWith('/lessons/'))) {
    r.resolve(Response.json(r.url.includes('/candidates/') ? candidates : {}));
  }
  await flush();
  click(e, '[data-act="prepare_capture"]');
  const request = e.fetches.at(-1);
  assert.equal(request.url, '/lessons/action');
  request.resolve(new Response('forbidden private-token', { status: 403 }));
  await flush();
  assert.match(inbox.textContent, /읽기 전용/);
  assert.ok(inbox.querySelector('[data-act="prepare_capture"]').disabled);
  assert.doesNotMatch(inbox.textContent, /private-token/);
});

test('Hub never downgrades a stale report choice to /answer; session decisions use /answer', async () => {
  const decisionRef = '33333333-3333-4333-8333-333333333333', reportId = '44444444-4444-4444-8444-444444444444';
  const option = { sessionId: 's1', options: { A: { text: 'Yes' } } };
  const e = await openHub({ reports: [{ reportId, latestRev: 3, revisions: [{ rev: 3 }] }],
    decisions: [{ ...option, id: 1, decisionRef, reportId }, { ...option, id: 2 }] });
  click(e, '[data-hub-tab="decisions"]');
  click(e, '[data-hub-decision][data-id="1"]');
  const write = e.fetches.at(-1);
  assert.equal(write.url, '/board/decision');
  const { requestId, ...body } = JSON.parse(write.opts.body);
  assert.match(requestId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.deepEqual(body, { reportId, expectedReportRev: 3, decisionRef, answer: { option: 'A' } });
  reply(write, 409, { ok: false, code: 'STALE' });
  await flush();
  assert.equal(posts(e).length, 0);
  click(e, '[data-hub-decision][data-id="2"]');
  assert.deepEqual(JSON.parse(posts(e)[0].opts.body), { sessionId: 's1', id: 2, option: 'A' });
});
const posts = e => e.fetches.filter(f => f.url === '/answer');
// a delivery line as the page draws it (icons.js loaded, as the page does): its stopwatch is the clock icon
const delivered = hhmm => new RegExp('전달됨 <svg class="ic ic-xs" aria-hidden="true" focusable="false"><use href="#i-clock"></use></svg>' + hhmm);
const reply = (r, status, json) => r.resolve({ status, json: async () => json });
function click(e, selector) {
  const t = e.document.querySelector(selector);
  assert.ok(t, 'rendered control ' + selector);
  return e.fire(t, 'click');
}
function prepare(e, s = session()) {
  e.page.receive(model(1, s)); e.page.open(s.id, 'ov');
  assert.equal(e.ctx.BriefAnnotate.add(s.id, note).ok, true);
  e.ctx.BriefAnnotate.decorate();
}

const WINDOW_KEY = 'w:w4:t185';
const windowSessions = () => [
  session({ id: 'a185', title: 'Current', tabId: 'w4:t185', tabLabel: 'Window', tabNumber: 185, lastActivityAt: '2026-10-23T02:00:00Z',
    plan: { planId: 'wp', goal: 'Window plan', tasks: [{ id: '1', state: 'doing', label: 'work' }] } }),
  session({ id: 'p185', title: 'Previous', tabId: 'w4:t185', alive: false, status: 'done', statusKey: 'done', lastActivityAt: 1,
    decisions: [{ id: 501, question: 'Previous decision', options: { A: { text: 'yes' } } }] }),
  session({ id: 'q185', title: 'Second pane', tabId: 'w4:t185', lastActivityAt: 2,
    planLink: { ownerId: 'a185', goal: 'Window plan' },
    plan: { planId: 'qp', goal: 'Pane plan', ownerSessionId: 'a185', tasks: [{ id: '1', state: 'doing', label: 'work' }] } }),
  session({ id: 'e-done', title: 'Standalone', alive: false, status: 'done', statusKey: 'done' }),
];
const windowModel = (seq, sessions = windowSessions()) => ({ seq, gen: 9, generatedAt: 0, sessions });
const shownWindow = e => e.ctx.BriefShell.shownOf(e.page.state.ui, e.page.state.ui.active);
function assertWindow(e, sid, sub) {
  assert.deepEqual(Array.from(e.page.state.ui.tabs), [WINDOW_KEY]);
  assert.equal(e.page.state.ui.active, WINDOW_KEY);
  assert.equal(shownWindow(e), sid);
  if (sub) assert.equal(e.page.state.ui.sub[sid], sub);
  assert.ok(e.byId.main.querySelector('.cv-page[data-sid="' + sid + '"]'), 'main shows ' + sid);
  assert.deepEqual(e.errors, []);
}

test('prev line: shown over p185 only; never over q185 while a185 is alive; returning focuses the selected sub-tab', () => {
  const e = makeController(); e.page.receive(windowModel(1));
  e.page.open('a185', 'plan');
  assert.equal(e.byId.main.querySelector('.cv-prevline'), null);
  e.page.open('q185', 'plan'); assertWindow(e, 'q185', 'plan');
  assert.equal(e.byId.main.querySelector('.cv-prevline'), null, 'a second alive pane is not a previous conversation');
  e.page.open('e-done', 'ov');
  assert.equal(e.byId.main.querySelector('.cv-prevline'), null, 'standalone ended conversations have no line');
  click(e, '#tabs [data-sh="close"][data-sid="e-done"]');
  e.page.open('p185', 'dec'); assertWindow(e, 'p185', 'dec');
  const go = e.byId.main.querySelector('.cv-prevgo');
  assert.ok(go);
  assert.equal(go.getAttribute('data-sh'), 'open');
  assert.equal(go.getAttribute('data-sid'), 'a185');
  go.focus();
  e.advance(600); e.page.receive(windowModel(2, windowSessions().map(s => s.id === 'p185' ? { ...s, headline: 'updated previous' } : s)));
  const kept = e.byId.main.querySelector('.cv-prevgo');
  assert.equal(e.document.activeElement, kept, 'a surviving return button retains focus');
  click(e, '#main .cv-prevgo'); assertWindow(e, 'a185', 'plan');
  assert.equal(e.byId.main.querySelector('.cv-prevline'), null);
  assert.equal(e.document.activeElement, e.byId.main.querySelector('.stabs [aria-selected="true"]'));
  assert.equal(e.document.activeElement.getAttribute('data-sub'), 'plan');
});

test('window entry points: every rendered navigation target shares one tab and highlights only the shown rows', () => {
  const contexts = [];
  const e = makeController({ configure(ctx) {
    const render = ctx.BriefConvo.render;
    ctx.BriefConvo.render = (s, ui, context) => { contexts.push({ sid: s.id, windowLive: context.windowLive }); return render(s, ui, context); };
  } }); e.page.receive(windowModel(1));
  click(e, '#side [data-row="a185"] [data-sh="open"]'); assertWindow(e, 'a185');
  if (e.document.querySelector('#side [data-sh="expand"][data-sid="a185"]').getAttribute('aria-expanded') !== 'true') {
    click(e, '#side [data-sh="expand"][data-sid="a185"]');
  }
  click(e, '#side .sh-prev [data-sid="p185"]'); assertWindow(e, 'p185');
  assert.deepEqual(contexts.at(-1), { sid: 'p185', windowLive: 'a185' });
  assert.ok(e.byId.side.querySelector('.sh-kid.sel [data-sid="p185"]'));
  assert.equal(e.byId.side.querySelector('[data-row="a185"]').classList.contains('sel'), false);
  click(e, '#rail [data-key="inbox"]');
  click(e, '#side .sh-it[data-sid="p185"]'); assertWindow(e, 'p185', 'dec');
  click(e, '#rail [data-key="conv"]');
  click(e, '#side [data-sh="fav"][data-sid="q185"]');
  click(e, '#side [data-sec="fav"] [data-sh="open"][data-sid="q185"]'); assertWindow(e, 'q185');
  assert.deepEqual(contexts.at(-1), { sid: 'q185', windowLive: null });
  const search = e.document.querySelector('[data-sh="search"]'); search.value = 'Second pane'; e.fire(search, 'input');
  click(e, '#side [data-row="q185"] [data-sh="open"]'); assertWindow(e, 'q185');
  for (const row of e.byId.side.querySelectorAll('[data-row]')) assert.equal(row.classList.contains('sel'), row.getAttribute('data-row') === 'q185');
  search.value = ''; e.fire(search, 'input');
  click(e, '#rail [data-key="plans"]');
  click(e, '#side .sh-it[data-sid="q185"]'); assertWindow(e, 'q185', 'plan');
  click(e, '#main [data-sh="open"][data-sid="a185"]'); assertWindow(e, 'a185');
  click(e, '#rail [data-key="archive"]');
  click(e, '#side [data-row="p185"] [data-sh="open"]'); assertWindow(e, 'p185');
  assert.ok(e.byId.side.querySelector('[data-row="p185"]').classList.contains('sel'));
  click(e, '#tabs [data-sh="close"]');
  click(e, '#main [data-sh="open"][data-sid="a185"]'); assertWindow(e, 'a185');
});

test('window history: sub pages, scroll, glow, sub fallback and annotation completion use the shown conversation', async () => {
  const e = makeController(); e.page.receive(windowModel(1)); e.page.open('p185', 'dec');
  assertWindow(e, 'p185', 'dec');
  const main = e.byId.main;
  main.scrollTop = 171;
  e.page.open('q185', 'plan'); main.scrollTop = 283;
  e.page.open('p185', 'dec'); assert.equal(main.scrollTop, 171);
  e.page.open('q185', 'plan'); assert.equal(main.scrollTop, 283);
  const fallback = e.document.createElement('button');
  fallback.setAttribute('data-act', 'sub'); fallback.setAttribute('data-sub', 'ov'); main.appendChild(fallback);
  e.fire(fallback, 'click'); assertWindow(e, 'q185', 'ov');
  e.advance(600); e.page.receive(windowModel(2, windowSessions().map(s => s.id === 'q185' ? { ...s, headline: 'changed pane' } : s)));
  assert.equal(main.querySelector('[data-block="head"]').classList.contains('flash'), true);
  e.advance(900); assert.equal(main.querySelector('[data-block="head"]').classList.contains('flash'), false);
  e.page.open('q185', 'plan');
  assert.equal(e.ctx.BriefAnnotate.add('q185', note).ok, true); e.ctx.BriefAnnotate.decorate();
  click(e, '[data-ann-act="send"]');
  assert.equal(JSON.parse(posts(e)[0].opts.body).sessionId, 'q185');
  reply(posts(e)[0], 200, { ok: true, key: 'window-note' }); await flush();
  assertWindow(e, 'q185', 'ov');
});

test('window hydration: legacy prefs, empty publication, real members and reload retain the selected window', () => {
  const storage = memoryStorage();
  const legacy = JSON.stringify({ tabs: ['p185', 'q185'], pinned: ['p185'], active: 'q185', sub: { q185: 'plan' } });
  storage.setItem('omo-briefing.ui.v1', legacy);
  const e = makeController({ localStorage: storage });
  e.page.receive(windowModel(1, []));
  assert.equal(e.page.state.ui.awaitingMembers, false);
  e.advance(600); e.page.receive(windowModel(2)); assertWindow(e, 'q185', 'plan');
  const next = makeController({ localStorage: storage });
  next.page.receive(windowModel(3)); assertWindow(next, 'q185', 'plan');
  assert.deepEqual(Array.from(next.page.state.ui.pinned), [WINDOW_KEY]);
  assert.equal(storage.getItem('omo-briefing.ui.v1'), legacy);
  assert.equal(e.page.state.ui.members.a185.at, Date.parse('2026-10-23T02:00:00Z'));
});

test('window restart: live follows replacement after publication and reload while look-back stays', () => {
  for (const lookBack of [false, true]) {
    const storage = memoryStorage(), e = makeController({ localStorage: storage });
    e.page.receive(windowModel(1)); e.page.open(lookBack ? 'p185' : 'a185', 'ov');
    const changed = windowSessions().map(s => s.id === 'a185' ? { ...s, alive: false } : s);
    changed.push(session({ id: 'new185', title: 'Replacement', tabId: 'w4:t185', lastActivityAt: 1792728000000 }));
    e.advance(600); e.page.receive(windowModel(2, changed)); assertWindow(e, lookBack ? 'p185' : 'new185');
    const next = makeController({ localStorage: storage }); next.page.receive(windowModel(3, changed));
    assertWindow(next, lookBack ? 'p185' : 'new185');
    assert.equal(next.ctx.BriefShell.windowLiveOf(next.page.state.model, next.page.state.ui), lookBack ? 'new185' : null);
  }
});

test('window round trip: activating its tab preserves the selected pane and sub page', () => {
  const e = makeController(); e.page.receive(windowModel(1)); e.page.open('q185', 'plan'); e.page.open('e-done', 'ov');
  click(e, '#tabs [data-sh="active"][data-sid="w:w4:t185"]');
  assert.equal(shownWindow(e), 'q185');
  assert.equal(e.page.state.ui.sub.q185, 'plan');
  assert.ok(e.byId.main.querySelector('.cv-page[data-sid="q185"]'));
  assert.ok(e.byId.side.querySelector('[data-row="q185"]').classList.contains('sel'));
  assert.deepEqual(e.errors, []);
});

test('window fold: each shown folded member loads once and a late sibling reply cannot repaint main', async () => {
  const e = makeController();
  const rows = [foldedRow({ id: 'p185', tabId: 'w4:t185' }), foldedRow({ id: 'old185', tabId: 'w4:t185' })];
  e.page.receive(windowModel(1, [...windowSessions().filter(s => s.id !== 'p185'), ...rows]));
  e.page.open('p185', 'rep'); e.page.open('p185', 'rep');
  assert.equal(convoCalls(e).length, 1); assert.equal(convoCalls(e)[0].url, '/convo/p185.json');
  sendConvo(convoCalls(e)[0], 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard({ id: 'p185' }) }); await flushTwice();
  assert.equal(e.byId.main.querySelectorAll('.rep').length, 3);
  e.page.open('old185', 'rep'); assert.equal(convoCalls(e)[1].url, '/convo/old185.json');
  e.page.open('q185', 'ov'); const html = e.byId.main.innerHTML, writes = e.byId.main.writes;
  sendConvo(convoCalls(e)[1], 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard({ id: 'old185', title: 'Late old card' }) }); await flushTwice();
  assert.equal(e.byId.main.innerHTML, html); assert.equal(e.byId.main.writes, writes);
  e.page.open('old185', 'rep'); assert.equal(convoCalls(e).length, 2);
  assert.equal(e.byId.main.querySelectorAll('.rep').length, 3);
  assertWindow(e, 'old185', 'rep');
});

test('C-CAP2 integration: trimmed notice is present only with the counter', () => {
  const e = makeController();
  e.page.receive(model(1, session(), { trimmed: { cards: 3 } }));
  assert.match(e.byId.app.textContent, /오래된 대화 3개는 자세한 정보를 줄였어요/);
  e.advance(600); e.page.receive(model(2));
  assert.doesNotMatch(e.byId.app.textContent, /오래된 대화/);
  assert.deepEqual(e.errors, []);
});

test('regions: seq-only refresh and sidebar search keep main, input, resize handle and scroll nodes', () => {
  const e = makeController(); prepare(e);
  const input = e.app.querySelector('[data-sh="search"]');
  const rz = e.app.querySelector('[data-sh="rz"]'), main = e.byId.main, list = e.app.querySelector('[data-sh-part="list"]');
  const content = main.firstChild, writes = [e.byId.rail.writes, e.byId.tabs.writes, main.writes, list.writes];
  list.scrollTop = 230; main.scrollTop = 340;
  input.value = 'Test'; input.focus(); e.fire(input, 'input');
  assert.equal(e.page.busy(), false, 'sidebar search focus cannot hold model updates');
  e.advance(600); e.page.receive(model(2));
  assert.equal(e.page.state.seq, 2);
  assert.equal(e.app.querySelector('[data-sh="search"]'), input);
  assert.equal(e.app.querySelector('[data-sh="rz"]'), rz);
  assert.equal(e.document.activeElement, input);
  assert.equal(input.value, 'Test');
  assert.equal(main.firstChild, content);
  assert.deepEqual([e.byId.rail.writes, e.byId.tabs.writes, main.writes], writes.slice(0, 3));
  assert.equal(main.scrollTop, 340); assert.equal(list.scrollTop, 230);
  assert.equal(e.ctx.BriefAnnotate.list('s1').length, 1);
  assert.deepEqual(e.errors, []);
});

test('conversation refresh glow and worker measurements use stable block and session identities', () => {
  const e = makeController({ modules: ['icons', 'view', 'plan-view', 'workers-view', 'convo-view', 'shell', 'annotate'] });
  const s = session({ live: { workers: [{ id: 'st_a', name: 'Worker', state: 'running', startedAt: 0, updatedAt: 0 }] } });
  e.page.receive(model(1, s)); e.page.open('s1', 'wk');
  const snap = e.ctx.BriefWorkersView.measure(e.byId.main);
  assert.ok(snap.cards.s1);
  assert.equal(snap.rows['s1\nwk/st_a'].el.getAttribute('data-block'), 'wk/st_a');
  e.advance(600); e.page.receive(model(2, { ...s, title: 'Changed' }));
  assert.equal(e.byId.main.querySelector('[data-block="head"]').classList.contains('flash'), true);
  e.advance(900);
  assert.equal(e.byId.main.querySelector('[data-block="head"]').classList.contains('flash'), false);
  assert.deepEqual(e.errors, []);
});

test('regions: a rail click with running workers keeps #main and #tabs (홈 shows the overview, the tab stays); worker rows use one clock per applied model', () => {
  // the page scripts' own Date.now() moves on every read: a render that reads it draws another pulse phase
  const e = makeController({ modules: ['icons', 'view', 'plan-view', 'workers-view', 'convo-view', 'shell', 'annotate'],
    configure: ctx => vm.runInContext('(function () { var t = 1700000000000; Date.now = function () { return t += 137; }; })();', ctx) });
  const s = session({ live: { workers: [{ id: 'st_a', name: 'Worker', state: 'running', startedAt: 0, updatedAt: 0 }] } });
  e.page.receive(model(1, s));
  const main = e.byId.main, tabs = e.byId.tabs;
  assert.match(main.innerHTML, /<span class="w-dot" style="animation-delay:-\d+ms"/, 'the overview card pulses');
  const railClicks = (where, keys) => {
    for (const key of keys) {
      const before = { main: main.innerHTML, tabs: tabs.innerHTML, writes: main.writes };
      click(e, `#rail [data-sh="view"][data-key="${key}"]`);
      assert.equal(e.page.state.ui.view, key, `${where} ${key}`);
      assert.equal(main.innerHTML, before.main, `${where} ${key}: #main HTML unchanged`);
      assert.equal(tabs.innerHTML, before.tabs, `${where} ${key}: #tabs HTML unchanged`);
      assert.equal(main.writes, before.writes, `${where} ${key}: #main not rewritten`);
    }
  };
  railClicks('overview', ['inbox', 'plans', 'home', 'archive', 'settings', 'conv']);
  // 65 s after the apply the same model's 작업자 sub-tab is drawn: its elapsed time is the current one, not the apply's
  e.advance(65_000);
  e.page.open('s1', 'wk');
  const timer = main.querySelector('[data-since]');
  assert.ok(timer, 'the stable timer node remains available to the ticker');
  assert.equal(timer.textContent, '1분 06초');
  assert.ok(timer.parentNode.querySelector('svg.ic use[href="#i-clock"]'), 'a separate Lucide clock precedes the timer');
  railClicks('작업자', ['inbox', 'plans', 'archive', 'settings', 'conv']);
  assert.equal(main.querySelector('[data-since]'), timer, 'rail navigation preserves the timer node');
  // 홈 (owner-approved #1135 B): the main pane shows the overview, the open conversation tab and its sub-tab stay
  const sid = e.page.state.ui.active, openTabs = e.page.state.ui.tabs.slice();
  assert.ok(sid);
  click(e, '#rail [data-sh="view"][data-key="home"]');
  assert.equal(e.page.state.ui.view, 'home');
  assert.equal(e.page.state.ui.active, null);
  assert.deepEqual(e.page.state.ui.tabs, openTabs, '홈 keeps the open tabs');
  assert.ok(main.querySelector('.overview'), '홈 draws the overview in #main');
  assert.ok(tabs.querySelector(`[data-sh="active"][data-sid="${sid}"]`), 'the conversation tab is still in #tabs');
  click(e, `#tabs [data-sh="active"][data-sid="${sid}"]`);
  assert.equal(e.page.state.ui.active, sid);
  assert.equal(main.querySelector('.overview'), null);
  assert.ok(main.querySelector('[data-since]'), 'back on the tab: the 작업자 sub-tab is drawn again');
  assert.deepEqual(e.errors, []);
});

test('regions: model changes keep an anchor offset and independent scroll for each sub-tab', () => {
  const e = makeController(); prepare(e);
  const main = e.byId.main, old = main.querySelector('[data-block="now"]');
  e.ctx.rects.set(main, { top: 40, left: 0, width: 1000, height: 800 });
  for (const b of main.querySelectorAll('[data-block]')) e.ctx.rects.set(b, { top: -200, left: 0, width: 500, height: 20 });
  e.ctx.rects.set(old, { top: 70, left: 0, width: 500, height: 80 });
  main.scrollTop = 500;
  // Layout is deterministic: the new now block moves 150px below its old offset.
  const original = e.page.restoreAnchor;
  const ctx = e.ctx;
  const decorate = ctx.BriefAnnotate.decorate;
  ctx.BriefAnnotate.decorate = () => {
    decorate();
    ctx.rects.set(main.querySelector('[data-block="now"]'), { top: 220, left: 0, width: 500, height: 80 });
  };
  e.advance(600); e.page.receive(model(2, session({ headline: 'changed' })));
  assert.equal(main.scrollTop, 650);
  ctx.BriefAnnotate.decorate = decorate;
  assert.equal(e.page.restoreAnchor, original);
  for (const b of main.querySelectorAll('[data-block]')) e.ctx.rects.set(b, { top: -200, left: 0, width: 500, height: 20 });
  e.page.open('s1', 'dec'); assert.equal(main.scrollTop, 0);
  main.scrollTop = 90;
  e.page.open('s1', 'ov'); assert.equal(main.scrollTop, 650);
  e.page.open('s1', 'dec'); assert.equal(main.scrollTop, 90);
});

test('anchor restore measures at the saved scroll, not the previous sub-tab scroll', () => {
  const e = makeController(); e.page.receive(model(1)); e.page.open('s1', 'ov');
  const main = e.byId.main, block = main.querySelector('[data-block="head"]');
  block.getBoundingClientRect = () => ({ top: 1000 - main.scrollTop, bottom: 1050 - main.scrollTop });
  main.scrollTop = 50;
  e.page.restoreAnchor({ id: 'head', top: 100 }, 900);
  assert.equal(main.scrollTop, 900);
});

test('known: every applied model records absence and prunes after 30 days without erasing current tabs', () => {
  const storage = memoryStorage();
  const e = makeController({ localStorage: storage });
  e.page.receive(model(1)); e.page.open('s1', 'dec');
  e.fire(e.byId.tabs.querySelector('[data-tab="s1"]'), 'dblclick');
  e.advance(600); e.page.receive({ seq: 2, sessions: [] });
  assert.equal(e.page.state.ui.absent.s1, 1600);
  assert.equal(e.page.state.ui.active, 's1');
  assert.match(e.byId.main.textContent, /지금 안 보임/);
  const remembered = JSON.parse(e.ctx.BriefShell.serialize(e.page.state.ui));
  assert.deepEqual([remembered.tabs, remembered.pinned, remembered.active, remembered.sub, remembered.seen, remembered.absent],
    [['s1'], ['s1'], 's1', { s1: 'dec' }, { s1: 1000 }, { s1: 1600 }]);
  const next = makeController({ localStorage: storage });
  assert.equal(next.page.state.ui.awaitingMembers, true);
  assert.deepEqual(JSON.parse(next.ctx.BriefShell.serialize(next.page.state.ui)), remembered);
  next.advance(31 * 86400000);
  assert.equal(next.page.state.ui.awaitingMembers, true);
  assert.deepEqual(JSON.parse(next.ctx.BriefShell.serialize(next.page.state.ui)), remembered);
  // The first applied model now publishes membership through the controller itself.
  next.page.receive({ seq: 3, sessions: [session({ id: 's2' })] });
  assert.equal(next.page.state.ui.awaitingMembers, false);
  assert.equal(next.page.state.ui.tabs.includes('s1'), false);
  assert.equal(next.page.state.ui.absent.s1, undefined);
  assert.equal(next.page.state.ui.active, null);
});

test('plan first open seeds only unset expansion keys and keeps an explicit collapse on later opens', () => {
  const e = makeController();
  const s = session({ plan: { planId: 'p1', goal: 'Goal', tasks: [{ id: '1', wave: 1, label: 'one', state: 'todo' }], waves: [{ n: 1, label: 'First' }] } });
  e.page.receive(model(1, s));
  assert.equal(e.page.state.ui.expanded['plan:p1'], undefined);
  click(e, '[data-sh="open"][data-sid="s1"]');
  click(e, '[data-act="sub"][data-sub="plan"]');
  assert.equal(e.page.state.ui.expanded['plan:p1'], true);
  assert.equal(e.page.state.ui.expanded['plan-tasks:p1'], true);
  assert.ok(e.byId.main.querySelector('.plan-expanded'));
  click(e, '[data-key="plan:p1"]');
  assert.equal(e.page.state.ui.expanded['plan:p1'], false);
  e.page.open('s1', 'ov'); e.page.open('s1', 'plan');
  assert.ok(e.byId.main.querySelector('.plan-collapsed'));
  e.page.state.ui.expanded['plan-tasks:p1'] = false;
  e.advance(600); e.page.receive(model(2, s));
  assert.equal(e.page.state.ui.expanded['plan-tasks:p1'], false);
});

test('details toggles, including annotation preview, survive main region refresh', () => {
  const e = makeController(); prepare(e);
  click(e, '[data-ann-act="list"]');
  for (const d of e.byId.main.querySelectorAll('details')) {
    assert.match(d.getAttribute('data-open-key'), /^cv:s1:/);
    e.toggleDetails(d);
  }
  const before = { ...e.page.state.ui.expanded };
  e.advance(600); e.page.receive(model(2, session({ headline: 'new headline' })));
  for (const d of e.byId.main.querySelectorAll('details')) assert.equal(d.open, before[d.getAttribute('data-open-key')]);
  assert.equal(e.page.state.ui.expanded['cv:s1:ann-prev'], true);
});

test('overview held-details toggles persist through the shipped renderer', () => {
  const e = makeController();
  const s = session({ decisions: [{ id: 1, question: 'Later', held: true, closed: true }] });
  e.page.receive(model(1, s));
  const details = e.byId.main.querySelector('.held-decs');
  assert.equal(details.getAttribute('data-open-key'), 'cv:s1:held');
  details.open = false; e.toggleDetails(details);
  e.advance(600); e.page.receive(model(2, { ...s, headline: 'updated' }));
  assert.equal(e.byId.main.querySelector('.held-decs').open, true);
  assert.match(e.ctx.BriefView.renderOverview(model(2, s), {}), /<details class="held-decs" data-open-key="cv:s1:held"><summary>/);
});

test('busy: real annotation editor and main selection hold refresh; sidebar selection and search do not', () => {
  const e = makeController(); e.page.receive(model(1)); e.page.open('s1', 'ov');
  click(e, '[data-ann-act="toggle"]');
  click(e, '[data-block="now"] [data-ann-act="block"]');
  assert.equal(e.ctx.BriefAnnotate.busy(), true);
  e.advance(600); e.page.receive(model(2));
  assert.equal(e.page.state.seq, 1);
  click(e, '[data-ann-act="cancel"]');
  e.document.activeElement = null; e.advance(100);
  assert.equal(e.page.state.seq, 2);
  e.selection.isCollapsed = false; e.selection.toString = () => 'selected'; e.selection.anchorNode = e.byId.main;
  e.page.receive(model(3));
  assert.equal(e.page.state.seq, 2);
  e.selection.anchorNode = e.byId.side;
  e.document.listeners.selectionchange(); e.advance(100);
  assert.equal(e.page.state.seq, 3, 'a selection in the sidebar is not a main hold');
  assert.deepEqual(e.errors, []);
});

test('annotation send success uses token and immutable UUID, clears only after storage success and opens feedback', async () => {
  const e = makeController(); prepare(e);
  const text = e.ctx.BriefAnnotate.compose(e.page.state.model.sessions[0]).text;
  click(e, '[data-ann-act="send"]');
  const request = posts(e)[0];
  assert.deepEqual(JSON.parse(request.opts.body), { kind: 'annotation', sessionId: 's1', requestId: '11111111-1111-4111-8111-000000000001', text });
  assert.equal(request.opts.headers['X-Board-Token'], 'tok-1');
  assert.match(e.byId.main.textContent, /보내는 중/);
  assert.equal(e.ctx.BriefAnnotate.list('s1').length, 1);
  assert.ok(e.ctx.BriefAnnotate.add('s1', note).error, 'in-flight notes cannot be silently lost');
  reply(request, 200, { ok: true, key: 'a-id' }); await flush();
  assert.equal(e.ctx.BriefAnnotate.list('s1').length, 0);
  assert.equal(e.ctx.sessionStorage.getItem('omo-briefing.annotation.s1'), null);
  assert.equal(e.byId.main.querySelector('[data-open-key="cv:s1:notes"]').open, true);
  assert.doesNotMatch(e.byId.main.textContent, /전달됨/);
  e.advance(600); e.page.receive(model(2, session({ notes: [{ key: 'a-id', at: 1, preview: 'stored', delivery: '전달됨 ⏱10:00' }] })));
  assert.match(e.byId.main.innerHTML, delivered('10:00'));
  assert.deepEqual(e.errors, []);
});

test('409 NO_ANNOTATION_SUPPORT keeps notes, shows Korean error and switches to Markdown copy', async () => {
  const e = makeController(); prepare(e); click(e, '[data-ann-act="send"]');
  reply(posts(e)[0], 409, { ok: false, code: 'NO_ANNOTATION_SUPPORT' }); await flush();
  assert.match(e.byId.main.textContent, /이 대화는 아직 주석을 못 받아요 - Markdown 복사로 붙여넣기/);
  assert.equal(e.ctx.BriefAnnotate.list('s1').length, 1);
  assert.equal(e.byId.main.querySelector('[data-ann-act="send"]'), null);
  click(e, '[data-ann-act="copy"]'); await flush();
  assert.match(e.ctx.copied, /상황판 피드백/);
  assert.equal(posts(e).length, 1);
  assert.deepEqual(e.errors, []);
});

test('annotation banner clears only on its matching delivered receipt and stays cleared through decision actions', async () => {
  const e = makeController();
  const s = session({ decisions: [{ id: 1, question: 'Which?', options: { A: { text: 'yes' } } }] });
  prepare(e, s);
  click(e, '[data-ann-act="send"]');
  const request = posts(e)[0], key = 'a-' + JSON.parse(request.opts.body).requestId;
  reply(request, 200, { ok: true, key }); await flush();
  const banner = () => e.byId.main.querySelector('.ann-msg');
  assert.ok(banner(), 'storage success is not delivery proof');
  const receiveNotes = (seq, notes) => {
    e.advance(600);
    e.page.receive(model(seq, { ...s, notes }));
  };
  receiveNotes(2, [{ key: 'a-other', at: 1, preview: 'other', delivery: '전달됨 ⏱10:00' }]);
  assert.ok(banner(), 'an unrelated receipt cannot clear this banner');
  receiveNotes(3, [{ key, at: 1, preview: 'stored', delivery: '전달 중' }]);
  assert.ok(banner(), 'admission without proof still waits');
  receiveNotes(4, [{ key, at: 1, preview: 'stored', delivery: '전달됨 ⏱10:01' }]);
  assert.equal(banner(), null, 'the matching proven receipt clears the banner');
  assert.match(e.byId.main.innerHTML, delivered('10:01'));
  click(e, '[data-act="ans-pick"]');
  assert.equal(banner(), null, 'later decision actions cannot restore a stale banner');
  assert.deepEqual(e.errors, []);
});

test('annotation errors preserve drafts; retries reuse the request; HTTP 200 without ok never claims success', async () => {
  for (const [status, code, message] of [[429, 'BUSY', /다른 답/], [503, 'PAUSED', /꺼져/], [413, 'TOO_LARGE', /너무 길어요/], [403, 'FORBIDDEN_TOKEN', /다시 열어/], [200, null, /200/]]) {
    const e = makeController({ sessionStorage: null }); prepare(e);
    click(e, '[data-ann-act="send"]'); const first = posts(e)[0];
    reply(first, status, { ok: false, code }); await flush();
    assert.match(e.byId.main.textContent, message);
    assert.equal(e.ctx.BriefAnnotate.list('s1').length, 1);
    assert.equal(e.reloads.length, 0);
    click(e, '[data-ann-act="send"]');
    assert.equal(posts(e)[1].opts.body, first.opts.body);
    reply(posts(e)[1], 200, { ok: true }); await flush();
    assert.equal(e.ctx.BriefAnnotate.list('s1').length, 0);
  }
});

test('annotation request conflict requires explicit new group and never discards the captured notes', async () => {
  const e = makeController(); prepare(e); click(e, '[data-ann-act="send"]');
  const first = posts(e)[0];
  reply(first, 409, { ok: false, code: 'REQUEST_ID_CONFLICT' }); await flush();
  assert.match(e.byId.main.textContent, /같은 묶음이 이미 다른 내용으로/);
  assert.equal(e.ctx.BriefAnnotate.list('s1').length, 1);
  click(e, '[data-act="ann-new"]');
  assert.equal(posts(e).length, 1, 'explicit reset does not send');
  click(e, '[data-ann-act="send"]');
  assert.notEqual(JSON.parse(posts(e)[1].opts.body).requestId, JSON.parse(first.opts.body).requestId);
  reply(posts(e)[1], 200, { ok: true }); await flush();
});

test('annotation 403 reload is bounded, carries notes and request ID, and never resends on startup', async () => {
  const storage = memoryStorage(), prefs = memoryStorage();
  const first = makeController({ sessionStorage: storage, localStorage: prefs }); prepare(first);
  click(first, '[data-ann-act="send"]');
  const body = posts(first)[0].opts.body;
  reply(posts(first)[0], 403, { ok: false, code: 'FORBIDDEN_TOKEN' }); await flush();
  assert.equal(first.reloads.length, 1);
  const next = makeController({ sessionStorage: storage, localStorage: prefs, token: 'new-token' });
  next.page.receive(model(1));
  assert.equal(next.ctx.BriefAnnotate.list('s1').length, 1);
  assert.equal(posts(next).length, 0);
  click(next, '[data-ann-act="send"]');
  assert.equal(posts(next)[0].opts.body, body);
  assert.equal(posts(next)[0].opts.headers['X-Board-Token'], 'new-token');
  reply(posts(next)[0], 403, { ok: false, code: 'FORBIDDEN_TOKEN' }); await flush();
  assert.equal(next.reloads.length, 0);
  assert.match(next.byId.main.textContent, /상황판을 다시 열어 주세요/);
});

test('generation reload keeps annotation drafts and the existing request without resending it', async () => {
  const storage = memoryStorage(), prefs = memoryStorage();
  const e = makeController({ generation: 8, sessionStorage: storage, localStorage: prefs });
  prepare(e); click(e, '[data-ann-act="send"]');
  const body = posts(e)[0].opts.body;
  reply(posts(e)[0], 429, { ok: false, code: 'BUSY' }); await flush();
  e.page.receive(model(2, session(), { gen: 9 }));
  assert.equal(e.reloads.length, 1);
  const next = makeController({ generation: 9, sessionStorage: storage, localStorage: prefs });
  next.page.receive(model(3, session(), { gen: 9 }));
  assert.equal(next.ctx.BriefAnnotate.list('s1').length, 1);
  assert.equal(posts(next).length, 0);
  click(next, '[data-ann-act="send"]');
  assert.equal(posts(next)[0].opts.body, body);
  reply(posts(next)[0], 200, { ok: true }); await flush();
});

test('generation reload restores the focused reply composer after its model renders', () => {
  const storage = memoryStorage();
  const s = session({ answerKinds: ['option', 'text'], status: 'needs_decision', tab: 'waiting',
    decisions: [{ id: 13, sessionId: 's1', question: 'Reply?', options: { A: { text: 'Yes' } }, answered: false, closed: false }] });
  const e = makeController({ generation: 8, sessionStorage: storage });
  e.page.receive(model(1, s, { gen: 8 }));
  click(e, '[data-act="ans-reply"][data-id="13"]');
  const input = e.app.querySelector('textarea[data-draft="13"]');
  assert.ok(input);
  input.value = 'draft before reload'; e.fire(input, 'input'); input.focus();
  const where = input.getAttribute('data-where');
  e.page.receive(model(2, s, { gen: 9 }));
  assert.equal(e.reloads.length, 0);
  e.document.activeElement = e.document.body;
  e.fire(input, 'focusout', { relatedTarget: e.document.body });
  e.advance(100);
  assert.equal(e.reloads.length, 1);
  const next = makeController({ generation: 9, sessionStorage: storage });
  next.page.receive(model(3, s, { gen: 9 }));
  const restored = next.app.querySelector('textarea[data-draft="13"][data-where="' + where + '"]');
  assert.ok(restored);
  assert.equal(next.page.state.ui.answers['13'].draft, 'draft before reload');
  assert.equal(restored.textContent, 'draft before reload');
  assert.equal(next.document.activeElement, restored, 'the original composer regains focus');
  assert.equal(next.reloads.length, 0);
});

test('generation reload eventually restores a focused dirty composer without blur', () => {
  const storage = memoryStorage();
  const s = session({ answerKinds: ['text'], status: 'needs_decision', tab: 'waiting',
    decisions: [{ id: 13, sessionId: 's1', question: 'Reply?', options: { A: { text: 'Yes' } }, answered: false, closed: false }] });
  const e = makeController({ generation: 8, sessionStorage: storage });
  e.page.receive(model(1, s, { gen: 8 }));
  click(e, '[data-act="ans-reply"][data-id="13"]');
  const input = e.app.querySelector('textarea[data-draft="13"]');
  input.value = 'draft'; e.fire(input, 'input'); input.focus();
  e.page.receive(model(2, s, { gen: 9 }));
  assert.equal(e.reloads.length, 0);
  e.advance(450);
  input.value = 'draft updated'; e.fire(input, 'input');
  e.advance(450);
  assert.equal(e.reloads.length, 0, 'typing restarts the release delay');
  e.advance(450);
  assert.equal(e.reloads.length, 1, 'focused composer must not block the generation reload forever');
  const next = makeController({ generation: 9, sessionStorage: storage });
  next.page.receive(model(3, s, { gen: 9 }));
  assert.equal(next.page.state.ui.answers['13'].draft, 'draft updated');
  assert.equal(next.document.activeElement, next.app.querySelector('textarea[data-draft="13"]'));
  assert.equal(next.reloads.length, 0);
});

test('generation reload restores an empty composer but respects a later focus move', () => {
  for (const moveFocus of [false, true]) {
    const storage = memoryStorage();
    const s = session({ answerKinds: ['text'], status: 'needs_decision', tab: 'waiting',
      decisions: [{ id: 13, sessionId: 's1', question: 'Reply?', options: { A: { text: 'Yes' } }, answered: false, closed: false }] });
    const e = makeController({ generation: 8, sessionStorage: storage });
    e.page.receive(model(1, s, { gen: 8 }));
    click(e, '[data-act="ans-reply"][data-id="13"]');
    const input = e.app.querySelector('textarea[data-draft="13"]');
    input.focus();
    e.page.receive(model(2, s, { gen: 9 }));
    if (moveFocus) {
      const button = e.app.querySelector('[data-act="ans-reply"][data-id="13"]');
      button.focus(); e.fire(button, 'focusin');
    } else e.document.activeElement = e.document.body;
    e.fire(input, 'focusout'); e.advance(100);
    assert.equal(e.reloads.length, 1);
    const next = makeController({ generation: 9, sessionStorage: storage });
    next.page.receive(model(3, s, { gen: 9 }));
    const restored = next.app.querySelector('textarea[data-draft="13"]');
    if (moveFocus) assert.equal(next.document.activeElement, next.document.body);
    else { assert.ok(restored); assert.equal(next.document.activeElement, restored); }
  }
});

test('regions: a newer generation requested while busy reloads on release even with no pending model', () => {
  const e = makeController({ generation: 8 });
  e.page.receive(model(1, session(), { gen: 8 }));
  e.page.open('s1', 'ov');
  e.selection.isCollapsed = false;
  e.selection.toString = () => 'held selection';
  e.selection.anchorNode = e.byId.main;
  e.page.receive(model(1, session(), { gen: 9 }));
  assert.equal(e.page.state.seq, 1, 'the model did not change');
  assert.equal(e.reloads.length, 0, 'busy holds the generation reload');
  e.selection.isCollapsed = true;
  e.selection.toString = () => '';
  e.document.listeners.selectionchange();
  e.advance(100);
  assert.equal(e.reloads.length, 1, 'release retries the generation reload');
});

test('fold expand: a model with nothing folded never loads or references folded history', () => {
  const { e, counter } = withFoldCounter({ protocol: 'file:', token: 'ignored' });
  const plain = session({ id: 'plain', alive: false, status: 'done', statusKey: 'done', tab: '끝남', headline: 'plain', lastActivityAt: 0 });
  e.page.receive(model(1, plain, { gen: 9 }));
  e.page.open('plain', 'rep');
  e.advance(600); e.page.receive(model(2, plain, { gen: 9 }));
  assert.equal(counter.inserted, 0, 'cumulative folded.js insertions are zero');
  assert.equal(foldedScripts(e).length, 0, 'no folded.js script node remains');
  assert.equal(e.page.state.full.size, 0, 'no full-card cache');
  assert.equal(e.fetches.length, 0, 'no folded history request');
});

test('decision and annotation sends share the same one-at-a-time POST queue', async () => {
  const e = makeController();
  prepare(e, session({ decisions: [{ id: 1, question: 'Which?', options: { A: { text: 'yes' } } }] }));
  click(e, '[data-act="ans-pick"]'); click(e, '[data-act="ans-send"]');
  click(e, '[data-ann-act="send"]');
  assert.equal(posts(e).length, 1);
  reply(posts(e)[0], 200, { ok: true }); await flush();
  assert.equal(posts(e).length, 2);
  assert.equal(JSON.parse(posts(e)[1].opts.body).kind, 'annotation');
  reply(posts(e)[1], 200, { ok: true }); await flush();
});

test('report pick uses the existing decision confirm and token-bearing answer transport', async () => {
  const e = makeController();
  const s = session({ decisions: [{ id: 1, question: 'Which?', options: { B: { text: 'second', consequence: 'result' } } }],
    reports: [{ id: 'r1', title: 'Report', decisionId: 1, images: [{ src: 'assets/' + 'a'.repeat(64) + '.png', option: 'B', alt: 'second', path: 'C:/project/second.png' }] }] });
  e.page.receive(model(1, s)); e.page.open('s1', 'rep');
  click(e, '[data-act="ans-pick"][data-dec="1"]');
  assert.equal(e.page.state.ui.active, 's1');
  assert.ok(e.byId.main.querySelector('.ans-confirm'));
  assert.equal(posts(e).length, 0);
  click(e, '[data-act="ans-send"]');
  assert.deepEqual(JSON.parse(posts(e)[0].opts.body), { id: 1, sessionId: 's1', option: 'B' });
  reply(posts(e)[0], 200, { ok: true }); await flush();
});

test('file mode and absent annotation capability offer copy before the owner starts composing', () => {
  for (const options of [{ protocol: 'file:', token: 'ignored' }, {}]) {
    const e = makeController(options);
    prepare(e, session({ answerKinds: options.protocol ? ['annotation'] : [] }));
    assert.equal(e.byId.main.querySelector('[data-ann-act="send"]'), null);
    assert.ok(e.byId.main.querySelector('[data-ann-act="copy"]'));
    assert.equal(posts(e).length, 0);
  }
});

test('new regions escape hostile model strings and tolerate absent capped fields', () => {
  const e = makeController();
  const evil = '<script>fake success</script><img src=x onerror=alert(1)>';
  const s = session({ title: evil, headline: evil, alive: undefined, briefSeq: undefined, todo: undefined, attachments: undefined, blockSources: undefined });
  e.page.receive(model(1, s)); e.page.open('s1', 'ov');
  assert.equal(e.app.querySelector('script'), null);
  assert.equal(e.app.querySelector('img'), null);
  assert.match(e.byId.main.innerHTML, /&lt;script&gt;/);
  assert.deepEqual(e.errors, []);
});

test('file-mode index written by the test contains no server token marker with all modules inlined', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-controller-file-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'index.html'), html = pageHtml(model(1), 9, { mode: 'file', token: 'not-for-file' });
  fs.writeFileSync(file, html);
  assert.equal(fs.readFileSync(file, 'utf8').includes('omo-board-token'), false);
  if (process.env.OMO_TASK7_FILE_PAGE) fs.copyFileSync(file, process.env.OMO_TASK7_FILE_PAGE);
});

test('fixture drift guard: real buildViewModel produces every board fixture key with the same type', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/view-model-board.json', import.meta.url), 'utf8'));
  const snapshot = { sessions: [], decisions: [], answers: [], receipts: [], closures: [], mirror: [], plans: [] };
  for (const s of fixture.sessions) {
    const auto = {
      work: { name: s.workName, phase: s.auto?.stage, done: s.auto?.todoDone, total: s.auto?.todoTotal },
      todo: { current: s.auto?.todoCurrent, next: s.auto?.todoNext, done: s.auto?.todoDone, total: s.auto?.todoTotal },
      workers: s.auto?.workers, live: s.live, todoItems: s.todo,
      ledgerPath: s.attachments.find(a => a.label === '실행 기록')?.path,
    };
    snapshot.sessions.push({
      sid: s.id, meta: { ...s, hostPid: s.alive ? 1 : null, running: s.chips.includes('작업 중'), pid: 1, auto },
      briefs: [{ seq: s.briefSeq, data: { at: s.lastBriefAt, brief: {
        title: s.title, status: s.status, headline: s.headline, changes: s.changes, done: s.done, next: s.next, flow: s.flow,
      } } }],
      reports: s.reports.map(r => ({ ...r, images: r.images.map(i => {
        const [, sha, ext] = /^assets\/([^.]+)\.(.+)$/.exec(i.src);
        return { ...i, sha, ext };
      }) })),
    });
    snapshot.decisions.push(...s.decisions);
    for (const d of s.decisions) {
      if (d.answer) snapshot.answers.push({ id: d.id, sessionId: s.id, ...d.answer });
      if (d.receipt) snapshot.receipts.push({ id: d.id, sessionId: s.id, ...d.receipt });
      if (d.closed) snapshot.closures.push({ id: d.id, reason: d.held ? 'held' : 'closed', questionPrompt: d.questionPrompt });
    }
    for (const n of s.notes) {
      snapshot.answers.push({ key: n.key, kind: 'annotation', sessionId: s.id, at: n.at, text: n.preview });
    }
    if (s.openQuestion) snapshot.mirror.push({ sid: s.id, data: { ...s.openQuestion, question: s.openQuestion.text } });
    if (s.plan) snapshot.plans.push({ planId: s.plan.planId,
      rev: { rev: s.plan.rev, at: s.plan.at, ownerSessionId: s.id, source: s.plan.source, plan: s.plan },
      status: { at: s.plan.checkedAt },
    });
  }
  const actual = buildViewModel(snapshot, fixture.generatedAt, { generation: fixture.gen, stateDir: 'C:/fixture/state',
    fold: false, // U1: this guard checks the full-row fixture; folded rows are covered by render.test.mjs's fold tests
    isAlive: pid => pid === 1, fs: { statSync(p) { if (p.includes('/senpi-task/tasks/')) return { isFile: () => true }; throw new Error('fixture evidence not on disk'); } } });
  function sameType(expected, got, at) {
    if (expected === null) { assert.equal(got, null, at); return; }
    if (Array.isArray(expected)) {
      assert.ok(Array.isArray(got), at + ' is an array');
      for (let i = 0; i < expected.length; i++) sameType(expected[i], got[i], at + '[' + i + ']');
    } else if (typeof expected === 'object') {
      assert.ok(got && typeof got === 'object', at + ' is an object');
      for (const [key, value] of Object.entries(expected)) {
        assert.ok(Object.hasOwn(got, key), at + '.' + key);
        sameType(value, got[key], at + '.' + key);
      }
    } else assert.equal(typeof got, typeof expected, at);
  }
  const { sessions: expectedSessions, ...expectedTop } = fixture;
  sameType(expectedTop, actual, 'vm');
  for (const s of expectedSessions) sameType(s, actual.sessions.find(a => a.id === s.id), 'sessions.' + s.id);
});

test('C-CAP2 integration: refresh without briefSeq keeps replacement rows visible and cannot inherit annotations', () => {
  const e = makeController();
  e.page.receive(model(1));
  e.page.open('s1', 'ov');
  click(e, '[data-ann-act="toggle"]');
  assert.ok(e.byId.side.querySelector('[data-sec="tabs"]').querySelector('[data-row="s1"]'), 'alive card initially appears under open tabs');
  const A = e.ctx.BriefAnnotate;
  assert.equal(A.add('s1', note).ok, true);
  A.decorate();
  assert.equal(e.byId.main.querySelectorAll('mark.am').length, 1);
  const next = session({ alive: undefined, briefSeq: undefined });
  delete next.alive; delete next.briefSeq;
  e.advance(600); e.page.receive(model(2, next));
  const row = e.byId.main.querySelector('.row.chg');
  assert.ok(row, 'replacement row stays visible');
  assert.equal(row.hasAttribute('data-block'), false);
  assert.equal(row.querySelector('mark.am'), null);
  assert.equal(row.querySelector('.anum'), null);
  assert.equal(row.querySelector('[data-ann-act="block"]'), null);
  assert.match(row.textContent, /same row/);
  assert.match(row.textContent, /C:\/project\/evidence.txt/);
  assert.equal(e.byId.main.querySelector('.row.done').hasAttribute('data-block'), false);
  assert.equal(A.list('s1')[0].gone, true);
  assert.equal(A.list('s1')[0].blocks[0], 'change/1/0');
  assert.equal(e.byId.side.querySelector('[data-sec="tabs"]').querySelector('[data-row="s1"]'), null, 'without alive, the card leaves the open-tabs group');
  assert.deepEqual(e.errors, []);
});

test('C-ASK integration: askLive and builtin notes render for true, absent flags mean false', () => {
  const e = makeController();
  const dec = { id: 1, question: 'Which?', options: { A: { text: 'yes' }, B: { text: 'no' } }, askLive: true };
  const s = session({ decisions: [dec], openQuestion: { text: 'native', builtin: true } });
  e.page.receive(model(1, s)); e.page.open('s1', 'ov');
  assert.match(e.byId.main.textContent, /터미널에도 같은 질문이 열려 있어요 - 어느 쪽에서 답해도 둘 다 닫혀요/);
  assert.match(e.byId.main.textContent, /터미널에서 답하세요 - 이 질문은 하네스 기본 질문창이라 상황판에서 닫을 수 없어요/);
  delete dec.askLive; delete s.openQuestion.builtin;
  e.advance(600); e.page.receive(model(2, s));
  assert.doesNotMatch(e.byId.main.textContent, /터미널에도 같은 질문|하네스 기본 질문창/);
  assert.match(e.byId.main.textContent, /native/);
  assert.deepEqual(e.errors, []);
});

const FOLD_KEY = 'a'.repeat(20);
const foldedRow = (patch = {}) => ({
  id: 'f1', title: 'Folded talk', alive: false, status: 'done', statusKey: 'done', tab: '끝남',
  headline: 'old headline', lastActivityAt: 0, briefSeq: 2,
  decisions: [{ id: 7, question: 'BASE QUESTION', options: { A: { text: 'yes' } }, answered: false, closed: false }],
  notes: [{ key: 'base-note', at: 1, preview: 'BASE NOTE' }],
  folded: { reports: 3, decisions: 1, key: FOLD_KEY },
  ...patch,
});
const fullCard = (patch = {}) => ({
  id: 'f1', title: 'Folded talk', alive: false, status: 'done', statusKey: 'done', tab: '끝남',
  headline: 'full headline', lastActivityAt: 1, briefSeq: 2,
  reports: [{ id: 'r1', title: 'Report one' }, { id: 'r2', title: 'Report two' }, { id: 'r3', title: 'Report three' }],
  changes: [{ text: 'full change', truth: 'reported', applied: 'none' }], done: [],
  notes: [{ key: 'server-note', at: 2, preview: 'SERVER NOTE' }],
  decisions: [{ id: 8, question: 'SERVER QUESTION', options: { A: { text: 'yes' } }, answered: false, closed: false }],
  answerKinds: ['annotation'],
  ...patch,
});
const convoCalls = e => e.fetches.filter(f => /^\/convo\//.test(f.url));
const sendConvo = (request, status, body) => request.resolve({ status, json: async () => body });
const flushTwice = async () => { await flush(); await flush(); };
const foldedScripts = e => e.document.head.querySelectorAll('script').map(s => s.src).filter(src => /(?:^|\/)folded\.js(?:\?|$)/.test(src));
const foldedScriptNodes = e => e.document.head.querySelectorAll('script').filter(s => /(?:^|\/)folded\.js(?:\?|$)/.test(s.src || ''));
function withFoldCounter(options = {}) {
  const counter = { inserted: 0 };
  const configure = options.configure;
  const e = makeController(Object.assign({}, options, { configure(ctx, rendered) {
    if (configure) configure(ctx, rendered);
    const head = ctx.document.head, add = head.appendChild.bind(head);
    head.appendChild = function (node) {
      if (node && typeof node.src === 'string' && /(?:^|\/)folded\.js(?:\?|$)/.test(node.src)) counter.inserted++;
      return add(node);
    };
  } }));
  return { e, counter };
}

test('fold expand: opening a folded conversation fetches its card once and renders all its reports', async () => {
  const e = makeController();
  e.page.receive(model(1, foldedRow(), { gen: 9 }));
  e.page.open('f1', 'rep');
  e.page.open('f1', 'rep');
  assert.match(e.byId.main.textContent, /전체 기록 불러오는 중…/);
  assert.equal(convoCalls(e).length, 1, 'one in-flight request for the same (sid, key)');
  assert.equal(convoCalls(e)[0].url, '/convo/f1.json');
  assert.equal(convoCalls(e)[0].opts.cache, 'no-store');
  sendConvo(convoCalls(e)[0], 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard() });
  await flushTwice();
  assert.equal(e.byId.main.querySelectorAll('.rep').length, 3);
  assert.match(e.byId.main.textContent, /Report three/);
  assert.deepEqual(e.errors, []);
});

test('fold expand: three live frames with an unchanged key make no request and leave #main untouched', async () => {
  const e = makeController();
  const row = foldedRow();
  e.page.receive(model(1, row, { gen: 9 })); e.page.open('f1', 'rep');
  sendConvo(convoCalls(e)[0], 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard() });
  await flushTwice();
  const main = e.byId.main, html = main.innerHTML, writes = main.writes;
  for (let seq = 2; seq <= 4; seq++) {
    e.advance(600);
    e.page.receive(model(seq, row, { gen: 9 }));
  }
  assert.equal(convoCalls(e).length, 1, 'the unchanged key never refetches');
  assert.equal(main.writes, writes, '#main is not rewritten');
  assert.equal(main.innerHTML, html);
  assert.deepEqual(e.errors, []);
});

test('fold expand: a changed key refetches the active conversation and a stale reply is discarded', async () => {
  const e = makeController();
  const firstKey = 'a'.repeat(20), secondKey = 'b'.repeat(20);
  e.page.receive(model(1, foldedRow(), { gen: 9 })); e.page.open('f1', 'rep');
  const stale = convoCalls(e)[0];
  e.advance(600);
  e.page.receive(model(2, foldedRow({ folded: { reports: 2, decisions: 1, key: secondKey } }), { gen: 9 }));
  assert.equal(convoCalls(e).length, 2, 'the new key starts its own request');
  const fresh = convoCalls(e)[1];
  sendConvo(stale, 200, { schema: 1, gen: 9, key: firstKey, session: fullCard({ title: 'STALE REPLY' }) });
  await flushTwice();
  assert.doesNotMatch(e.byId.main.textContent, /STALE REPLY/);
  assert.match(e.byId.main.textContent, /전체 기록 불러오는 중…/);
  sendConvo(fresh, 200, { schema: 1, gen: 9, key: secondKey, session: fullCard({
    title: 'FRESH', reports: [{ id: 'r1', title: 'Report one' }, { id: 'r2', title: 'Report two' }],
  }) });
  await flushTwice();
  assert.equal(e.byId.main.querySelectorAll('.rep').length, 2);
  assert.match(e.byId.main.textContent, /Report two/);
  assert.deepEqual(e.errors, []);
});

test('fold expand: file mode inserts folded.js once per key and makes no fetch or POST', async () => {
  const { e, counter } = withFoldCounter({ protocol: 'file:', token: 'ignored' });
  const row = foldedRow();
  e.page.receive(model(1, row, { gen: 9, foldedKey: 'agg-1' }));
  e.page.open('f1', 'rep');
  assert.equal(foldedScripts(e).length, 1);
  assert.equal(foldedScripts(e)[0], 'folded.js?v=agg-1');
  e.ctx.__briefFolded({ schema: 2, gen: 9, key: 'agg-1', sessions: { f1: fullCard() } });
  e.ctx.__briefFolded({ schema: 1, gen: 8, key: 'agg-1', sessions: { f1: fullCard() } });
  e.ctx.__briefFolded({ schema: 1, gen: 9, key: 'other', sessions: { f1: fullCard() } });
  assert.equal(e.byId.main.querySelectorAll('.rep').length, 0, 'schema, generation and key are validated');
  const firstScript = foldedScriptNodes(e)[0];
  e.ctx.__briefFolded({ schema: 1, gen: 9, key: 'agg-1', sessions: { f1: fullCard() } });
  e.fire(firstScript, 'load');
  assert.equal(e.byId.main.querySelectorAll('.rep').length, 3);
  e.advance(600); e.page.receive(model(2, row, { gen: 9, foldedKey: 'agg-1' })); e.page.open('f1', 'rep');
  assert.equal(counter.inserted, 1, 'one script insertion per folded key');
  assert.equal(counter.inserted, 1, 'cumulative insertions stay at one');
  assert.equal(e.fetches.length, 0, 'no fetch in file mode');
  assert.equal(posts(e).length, 0, 'no POST in file mode');
  assert.deepEqual(e.errors, []);
});

test('fold expand: a completed stale file payload clears its flight and exposes retry', () => {
  const { e, counter } = withFoldCounter({ protocol: 'file:', token: 'ignored' });
  e.page.receive(model(1, foldedRow(), { gen: 9, foldedKey: 'agg-1' }));
  e.page.open('f1', 'rep');
  assert.equal(counter.inserted, 1);
  const first = foldedScriptNodes(e)[0];
  e.ctx.__briefFolded({ schema: 2, gen: 9, key: 'agg-1', sessions: { f1: fullCard() } });
  e.fire(first, 'load');
  assert.match(e.byId.main.textContent, /전체 기록 다시 불러오기/);
  assert.doesNotMatch(e.byId.main.textContent, /전체 기록 불러오는 중…/);
  assert.equal(e.page.state.fullFlight['file|agg-1'], undefined, 'the completed load cleared its flight');
  assert.equal(e.page.state.foldedFor, null, 'no success marker for a rejected payload');
  assert.equal(foldedScripts(e).length, 0, 'the completed script is removed');
  click(e, '[data-act="fold-retry"]');
  assert.equal(counter.inserted, 2, 'retry starts a fresh script insertion');
  const second = foldedScriptNodes(e)[0];
  e.ctx.__briefFolded({ schema: 1, gen: 9, key: 'agg-1', sessions: { f1: fullCard() } });
  e.fire(second, 'load');
  assert.equal(e.byId.main.querySelectorAll('.rep').length, 3);
  assert.deepEqual(e.errors, []);
});

test('fold expand: known HTTP, payload and network causes stay finite and retry recovers', async () => {
  const e = makeController();
  e.page.receive(model(1, foldedRow(), { gen: 9 }));
  e.page.open('f1', 'rep');
  const main = e.byId.main;
  const cause = () => {
    const fold = main.querySelector('.cv-fold');
    return fold ? fold.getAttribute('data-cause') : null;
  };
  const code = () => {
    const fold = main.querySelector('.cv-fold');
    return fold ? fold.getAttribute('data-code') : null;
  };
  assert.equal(cause(), null, 'loading has no error cause');
  sendConvo(convoCalls(e)[0], 500, {});
  await flushTwice();
  assert.equal(cause(), 'http');
  assert.equal(code(), '500');
  assert.ok(main.querySelector('.cv-fold-note').textContent.length > 0, 'visible explanation');
  click(e, '[data-act="fold-retry"]');
  convoCalls(e)[1].resolve({ status: 200, json: async () => { throw new Error('bad json'); } });
  await flushTwice();
  assert.equal(cause(), 'payload');
  click(e, '[data-act="fold-retry"]');
  sendConvo(convoCalls(e)[2], 200, { schema: 1, gen: 9, key: 'wrong-key', session: fullCard() });
  await flushTwice();
  assert.equal(cause(), 'payload');
  click(e, '[data-act="fold-retry"]');
  convoCalls(e)[3].reject(new Error('network down'));
  await flushTwice();
  assert.equal(cause(), 'network');
  assert.ok(e.errors.some((x) => /convo load/.test(String((x && x.message) || x))), 'network rejection is logged, not swallowed');
  click(e, '[data-act="fold-retry"]');
  sendConvo(convoCalls(e)[4], 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard() });
  await flushTwice();
  assert.equal(main.querySelector('.cv-fold'), null);
  assert.equal(main.querySelectorAll('.rep').length, 3);
});

test('fold expand: file load, payload and missing causes stay finite and retry loads the restored script', async () => {
  const { e, counter } = withFoldCounter({ protocol: 'file:', token: 'ignored' });
  const row = foldedRow();
  e.page.receive(model(1, row, { gen: 9, foldedKey: 'agg-1' }));
  e.page.open('f1', 'rep');
  const main = e.byId.main;
  const cause = () => {
    const fold = main.querySelector('.cv-fold');
    return fold ? fold.getAttribute('data-cause') : null;
  };
  const first = foldedScriptNodes(e)[0];
  e.fire(first, 'error');
  assert.equal(cause(), 'file-load');
  assert.ok(main.querySelector('[data-act="fold-retry"]'), 'file-load retry');
  click(e, '[data-act="fold-retry"]');
  assert.equal(counter.inserted, 2, 'retry requests a fresh script');
  e.ctx.__briefFolded({ schema: 2, gen: 9, key: 'agg-1', sessions: { f1: fullCard() } });
  e.fire(foldedScriptNodes(e)[0], 'load');
  assert.equal(cause(), 'missing');
  click(e, '[data-act="fold-retry"]');
  assert.equal(counter.inserted, 3);
  e.ctx.__briefFolded({ schema: 1, gen: 9, key: 'agg-1', sessions: { f1: fullCard() } });
  e.fire(foldedScriptNodes(e)[0], 'load');
  assert.equal(main.querySelector('.cv-fold'), null);
  assert.equal(main.querySelectorAll('.rep').length, 3);

  const missing = makeController({ protocol: 'file:' });
  missing.page.receive(model(1, foldedRow(), { gen: 9 }));
  missing.page.open('f1', 'rep');
  const missingFold = missing.byId.main.querySelector('.cv-fold');
  assert.equal(missingFold && missingFold.getAttribute('data-cause'), 'unready');
  assert.ok(missing.byId.main.querySelector('[data-act="fold-retry"]'), 'file-missing retry');
});

test('fold expand: an unfolded frame followed by the same folded key reloads its pruned history', () => {
  const { e, counter } = withFoldCounter({ protocol: 'file:', token: 'ignored' });
  const folded = foldedRow();
  e.page.receive(model(1, folded, { gen: 9, foldedKey: 'agg-1' }));
  e.page.open('f1', 'rep');
  let script = foldedScriptNodes(e)[0];
  e.ctx.__briefFolded({ schema: 1, gen: 9, key: 'agg-1', sessions: { f1: fullCard() } });
  e.fire(script, 'load');
  assert.equal(e.byId.main.querySelectorAll('.rep').length, 3);
  assert.equal(counter.inserted, 1);
  const unfolded = Object.assign({}, folded);
  delete unfolded.folded; delete unfolded.chips;
  e.advance(600); e.page.receive(model(2, unfolded, { gen: 9 }));
  assert.equal(e.page.state.full.size, 0, 'the unfolded frame prunes the cached card');
  e.advance(600); e.page.receive(model(3, folded, { gen: 9, foldedKey: 'agg-1' }));
  e.page.open('f1', 'rep');
  assert.equal(counter.inserted, 2, 'the same key reloads after its usable card was pruned');
  script = foldedScriptNodes(e)[0];
  e.ctx.__briefFolded({ schema: 1, gen: 9, key: 'agg-1', sessions: { f1: fullCard() } });
  e.fire(script, 'load');
  assert.equal(e.byId.main.querySelectorAll('.rep').length, 3);
  e.advance(600); e.page.receive(model(4, folded, { gen: 9, foldedKey: 'agg-1' }));
  assert.equal(counter.inserted, 2, 'an unchanged key with its card does not load again');
  assert.deepEqual(e.errors, []);
});

test('fold expand: a failed load shows 전체 기록 다시 불러오기, never 보고서 0', async () => {
  const e = makeController();
  e.page.receive(model(1, foldedRow(), { gen: 9 })); e.page.open('f1', 'rep');
  const main = e.byId.main;
  sendConvo(convoCalls(e)[0], 500, {});
  await flushTwice();
  assert.match(main.textContent, /전체 기록 다시 불러오기/);
  assert.doesNotMatch(main.textContent, /보고서 0/);
  click(e, '[data-act="fold-retry"]');
  assert.equal(convoCalls(e).length, 2);
  sendConvo(convoCalls(e)[1], 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard() });
  await flushTwice();
  assert.equal(main.querySelectorAll('.rep').length, 3);
  assert.deepEqual(e.errors, []);
});

test('fold expand: a 404 shows the restart hint', async () => {
  const e = makeController();
  e.page.receive(model(1, foldedRow(), { gen: 9 })); e.page.open('f1', 'rep');
  sendConvo(convoCalls(e)[0], 404, {});
  await flushTwice();
  assert.ok(e.byId.main.textContent.includes('이 상황판 서버는 접은 대화 펼치기를 모르는 이전 세대입니다. 대화를 재시작하면 최신 상황판이 열립니다.'));
  assert.equal(e.byId.main.querySelector('[data-act="fold-retry"]'), null);
  assert.deepEqual(e.errors, []);
});

test('fold expand: server causes are named next to the panel and retry recovers', async () => {
  const cases = [
    {
      name: 'HTTP 500',
      cause: /서버 응답 오류 \(500\)/,
      stateCause: 'http',
      stateCode: '500',
      send: (e) => sendConvo(convoCalls(e)[0], 500, {}),
    },
    {
      name: 'bad JSON',
      cause: /서버 응답 형식 오류/,
      stateCause: 'payload',
      send: (e) => convoCalls(e)[0].resolve({ status: 200, json: async () => { throw new Error('bad json'); } }),
    },
    {
      name: 'contract mismatch',
      cause: /서버 응답 형식 오류/,
      stateCause: 'payload',
      send: (e) => sendConvo(convoCalls(e)[0], 200, { schema: 2, gen: 9, key: FOLD_KEY, session: fullCard() }),
    },
    {
      name: 'network reject',
      cause: /서버 연결 오류/,
      stateCause: 'network',
      send: (e) => convoCalls(e)[0].reject(new Error('ECONNREFUSED secret stack at 127.0.0.1')),
      noLeak: true,
    },
  ];
  for (const item of cases) {
    const e = makeController();
    e.page.receive(model(1, foldedRow(), { gen: 9 })); e.page.open('f1', 'rep');
    item.send(e);
    await flushTwice();
    const panel = e.byId.main.querySelector('.cv-fold');
    assert.ok(panel, item.name + ': error panel');
    assert.equal(panel.getAttribute('data-fold'), 'error', item.name + ': panel state');
    assert.equal(panel.getAttribute('data-cause'), item.stateCause, item.name + ': finite cause');
    assert.equal(panel.getAttribute('data-code'), item.stateCode || null, item.name + ': HTTP code only for HTTP');
    assert.match(e.byId.main.textContent, item.cause, item.name + ': known cause');
    assert.match(e.byId.main.textContent, /전체 기록 다시 불러오기/, item.name + ': retry');
    if (item.noLeak) assert.doesNotMatch(e.byId.main.textContent, /ECONNREFUSED|secret|127\.0\.0\.1|stack/i, item.name + ': no raw error leak');
    const before = convoCalls(e).length;
    click(e, '[data-act="fold-retry"]');
    assert.equal(convoCalls(e).length, before + 1, item.name + ': retry request');
    sendConvo(convoCalls(e)[convoCalls(e).length - 1], 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard() });
    await flushTwice();
    assert.equal(e.byId.main.querySelectorAll('.rep').length, 3, item.name + ': recovered reports');
    assert.equal(e.byId.main.querySelector('.cv-fold'), null, item.name + ': panel gone');
  }
});

test('fold expand: file causes are named and retry recovers', () => {
  const { e, counter } = withFoldCounter({ protocol: 'file:', token: 'ignored' });
  e.page.receive(model(1, foldedRow(), { gen: 9, foldedKey: 'agg-1' }));
  e.page.open('f1', 'rep');
  const first = foldedScriptNodes(e)[0];
  e.fire(first, 'error');
  assert.equal(e.byId.main.querySelector('.cv-fold').getAttribute('data-fold'), 'error');
  assert.equal(e.byId.main.querySelector('.cv-fold').getAttribute('data-cause'), 'file-load');
  assert.match(e.byId.main.textContent, /접힌 기록 파일 오류/);
  assert.match(e.byId.main.textContent, /전체 기록 다시 불러오기/);
  click(e, '[data-act="fold-retry"]');
  assert.equal(counter.inserted, 2, 'retry re-inserts the file');
  const second = foldedScriptNodes(e)[0];
  e.ctx.__briefFolded({ schema: 1, gen: 9, key: 'agg-1', sessions: { f1: fullCard() } });
  e.fire(second, 'load');
  assert.equal(e.byId.main.querySelectorAll('.rep').length, 3, 'file retry recovers the full record');

  const missing = withFoldCounter({ protocol: 'file:', token: 'ignored' });
  missing.e.page.receive(model(1, foldedRow(), { gen: 9, foldedKey: 'agg-1' }));
  missing.e.page.open('f1', 'rep');
  missing.e.fire(foldedScriptNodes(missing.e)[0], 'load');
  assert.equal(missing.e.byId.main.querySelector('.cv-fold').getAttribute('data-cause'), 'missing');
  assert.match(missing.e.byId.main.textContent, /접힌 기록에 이 대화가 없어요/);

  const unready = withFoldCounter({ protocol: 'file:', token: 'ignored' });
  unready.e.page.receive(model(1, foldedRow(), { gen: 9 }));
  unready.e.page.open('f1', 'rep');
  assert.equal(unready.e.byId.main.querySelector('.cv-fold').getAttribute('data-cause'), 'unready');
  assert.match(unready.e.byId.main.textContent, /아직 준비되지 않았어요/);
  unready.e.page.receive(model(2, foldedRow(), { gen: 9, foldedKey: 'agg-1' }));
  unready.e.advance(600);
  click(unready.e, '[data-act="fold-retry"]');
  assert.equal(unready.counter.inserted, 1, 'a retry starts once the file key exists');
  unready.e.ctx.__briefFolded({ schema: 1, gen: 9, key: 'agg-1', sessions: { f1: fullCard() } });
  unready.e.fire(foldedScriptNodes(unready.e)[0], 'load');
  assert.equal(unready.e.byId.main.querySelectorAll('.rep').length, 3, 'unready retry recovers');
});

test('fold expand: file retry uses a fresh safe numeric cache-buster', () => {
  const { e, counter } = withFoldCounter({ protocol: 'file:', token: 'ignored' });
  e.page.receive(model(1, foldedRow(), { gen: 9, foldedKey: 'agg-1' }));
  e.page.open('f1', 'rep');
  assert.equal(foldedScripts(e)[0], 'folded.js?v=agg-1', 'the first load has no retry suffix');
  e.fire(foldedScriptNodes(e)[0], 'error');
  click(e, '[data-act="fold-retry"]');
  assert.equal(counter.inserted, 2, 'one fresh script for the first retry');
  const retry1 = foldedScripts(e)[0];
  assert.equal(retry1, 'folded.js?v=agg-1&r=1', 'the retry cache-buster is numeric');
  assert.match(retry1, /^folded\.js\?v=[A-Za-z0-9._~-]+&r=[1-9]\d*$/, 'the retry query is a safe key + positive integer');
  e.fire(foldedScriptNodes(e)[0], 'error');
  click(e, '[data-act="fold-retry"]');
  assert.equal(counter.inserted, 3, 'a second retry is another fresh script');
  assert.equal(foldedScripts(e)[0], 'folded.js?v=agg-1&r=2', 'the counter increments monotonically');
  e.ctx.__briefFolded({ schema: 1, gen: 9, key: 'agg-1', sessions: { f1: fullCard() } });
  e.fire(foldedScriptNodes(e)[0], 'load');
  assert.equal(e.byId.main.querySelectorAll('.rep').length, 3, 'the retried script recovers the full record');
  assert.deepEqual(e.errors, []);

  const unsafe = withFoldCounter({ protocol: 'file:', token: 'ignored' });
  unsafe.e.page.receive(model(1, foldedRow(), { gen: 9, foldedKey: 'agg 1&x' }));
  unsafe.e.page.open('f1', 'rep');
  assert.equal(foldedScripts(unsafe.e)[0], 'folded.js?v=agg%201%26x', 'the aggregate file key is URL-encoded, not concatenated raw');
  unsafe.e.fire(foldedScriptNodes(unsafe.e)[0], 'error');
  click(unsafe.e, '[data-act="fold-retry"]');
  assert.equal(foldedScripts(unsafe.e)[0], 'folded.js?v=agg%201%26x&r=1', 'the numeric suffix cannot be injected by the key');
});

test('fold expand: an unfolded row keeps its own decisions', () => {
  const e = makeController();
  const plain = { ...foldedRow() };
  delete plain.folded;
  e.page.receive(model(1, plain, { gen: 9 }));
  e.page.open('f1', 'ov');
  assert.match(e.byId.main.textContent, /BASE QUESTION/);
  assert.deepEqual(e.errors, []);
});

test('fold expand: decisions come from the full card after hydration; notes stay from the base row', async () => {
  const e = makeController();
  e.page.receive(model(1, foldedRow(), { gen: 9 })); e.page.open('f1', 'ov');
  sendConvo(convoCalls(e)[0], 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard() });
  await flushTwice();
  const main = e.byId.main;
  e.page.open('f1', 'rep');
  assert.equal(main.querySelectorAll('.rep').length, 3, 'the full report history is rendered');
  e.page.open('f1', 'ov');
  assert.match(main.textContent, /SERVER QUESTION/);
  assert.doesNotMatch(main.textContent, /BASE QUESTION/);
  assert.match(main.textContent, /BASE NOTE/);
  assert.doesNotMatch(main.textContent, /SERVER NOTE/);
  assert.deepEqual(e.errors, []);
});

test('fold expand: the expanded card shows the full decision options, consequence, reason and answer', async () => {
  const e = makeController();
  e.page.receive(model(1, foldedRow(), { gen: 9 })); e.page.open('f1', 'ov');
  const decisions = [{
    id: 8, question: 'SERVER QUESTION', recommend: 'B', reason: 'FULL REASON', answered: false, closed: false,
    options: { A: { text: 'FULL OPTION A', consequence: 'FULL CONSEQUENCE' }, B: { text: 'FULL OPTION B' } },
  }, {
    id: 9, question: 'ANSWERED QUESTION', answered: true, closed: false, options: { A: { text: 'FULL ANSWERED OPTION' } },
    answer: { option: 'A', text: '', at: 3 }, receipt: null, delivery: '전달됨 ⏱11:57',
  }];
  sendConvo(convoCalls(e)[0], 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard({ decisions }) });
  await flushTwice();
  e.page.open('f1', 'ov');
  const text = e.byId.main.textContent;
  for (const s of ['FULL OPTION A', 'FULL OPTION B', 'FULL CONSEQUENCE', 'FULL REASON', 'FULL ANSWERED OPTION']) assert.ok(text.includes(s), `the expanded card shows ${s} from the full card`);
  assert.doesNotMatch(text, /BASE QUESTION/);
  assert.deepEqual(e.errors, []);
});

test('fold render: overview, convo view, sidebar, search and inbox render a model with folded rows without a thrown error', () => {
  const e = makeController();
  const folded = foldedRow();
  e.page.receive({ seq: 1, generatedAt: 0, gen: 9, foldedKey: 'agg-1', sessions: [session(), folded] });
  assert.match(e.byId.main.textContent, /Folded talk/);
  e.page.open('f1', 'ov');
  assert.match(e.byId.main.textContent, /전체 기록 불러오는 중…/);
  for (const key of ['inbox', 'plans', 'home', 'archive', 'settings', 'conv']) {
    click(e, `#rail [data-sh="view"][data-key="${key}"]`);
  }
  const input = e.app.querySelector('[data-sh="search"]');
  input.value = 'Folded'; e.fire(input, 'input');
  click(e, '#rail [data-sh="view"][data-key="inbox"]');
  assert.deepEqual(e.errors, []);
});

test('fold retry focus: loading and recovery keep a non-approval panel anchor', async () => {
  const e = makeController();
  e.page.receive(model(1, foldedRow(), { gen: 9 })); e.page.open('f1', 'rep');
  sendConvo(convoCalls(e)[0], 500, {});
  await flushTwice();
  const retry = e.byId.main.querySelector('[data-act="fold-retry"]');
  retry.focus();
  click(e, '[data-act="fold-retry"]');
  const loading = e.byId.main.querySelector('.cv-panel[data-fold-focus]');
  assert.ok(loading, 'folded conversation has a persistent panel anchor');
  assert.equal(e.document.activeElement, loading, 'retry hands focus to the loading panel');
  assert.equal(loading.getAttribute('tabindex'), '-1', 'anchor does not enter the natural Tab order');
  assert.equal(loading.querySelector('.cv-fold').getAttribute('data-fold'), 'loading');
  sendConvo(convoCalls(e).at(-1), 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard() });
  await flushTwice();
  const recovered = e.byId.main.querySelector('.cv-panel[data-fold-focus]');
  assert.equal(e.document.activeElement, recovered, 'recovery restores the same logical panel identity');
  assert.equal(recovered.querySelectorAll('.rep').length, 3);
  assert.equal(recovered.querySelector('.cv-fold'), null);
  assert.deepEqual(e.errors, []);
});

test('fold retry focus: pending recovery does not take focus back after the user leaves', async () => {
  const e = makeController();
  e.page.receive({ ...model(1, foldedRow(), { gen: 9 }), sessions: [foldedRow(), session()] });
  e.page.open('f1', 'rep');
  sendConvo(convoCalls(e)[0], 500, {});
  await flushTwice();
  e.byId.main.querySelector('[data-act="fold-retry"]').focus();
  click(e, '[data-act="fold-retry"]');
  const outside = e.byId.rail.querySelector('button');
  outside.focus();
  sendConvo(convoCalls(e).at(-1), 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard() });
  await flushTwice();
  assert.equal(e.document.activeElement, outside, 'an explicit focus move remains authoritative');
  e.page.open('s1', 'ov');
  assert.equal(e.page.state.ui.active, 's1');
  assert.equal(e.byId.main.querySelector('.cv-page').getAttribute('data-sid'), 's1');
  assert.deepEqual(e.errors, []);
});

test('fold retry focus: a completed request cannot reopen the conversation the user left', async () => {
  const e = makeController();
  e.page.receive({ ...model(1, foldedRow(), { gen: 9 }), sessions: [foldedRow(), session()] });
  e.page.open('f1', 'rep');
  sendConvo(convoCalls(e)[0], 500, {});
  await flushTwice();
  e.byId.main.querySelector('[data-act="fold-retry"]').focus();
  click(e, '[data-act="fold-retry"]');
  e.page.open('s1', 'ov');
  const outside = e.byId.rail.querySelector('button');
  outside.focus();
  const content = e.byId.main.innerHTML;
  sendConvo(convoCalls(e).at(-1), 200, { schema: 1, gen: 9, key: FOLD_KEY, session: fullCard() });
  await flushTwice();
  assert.equal(e.page.state.ui.active, 's1');
  assert.equal(e.byId.main.innerHTML, content);
  assert.equal(e.document.activeElement, outside);
  assert.deepEqual(e.errors, []);
});


test('task 4: sheet interaction, tabs, keyboard navigation, focus trap, Escape/close, background inert, and vanishing card fallback', () => {
  const e = makeController({
    modules: ['icons', 'view', 'plan-view', 'roadmap-view', 'workers-view', 'convo-view', 'shell', 'annotate'],
  });

  const roadmaps = [{
    roadmapId: 'rm_test',
    projectionPath: '/path/test.json',
    revision: 1,
    checkedAt: new Date(1000).toISOString(),
    stale: false,
    error: null,
    tracks: [{ id: 'T', label: 'Track T', stageIds: ['S1', 'S2'] }],
    stages: [
      {
        id: 'S1', label: '단계 1', goal: '1단계 목표', sourceId: 'T',
        requirementsKnown: true,
        requires: [{ kind: 'decision', gateId: 'g1', decisionId: 10, state: 'open', scope: '범위 1', operation: 'scope' }],
        accepts: [{ kind: 'receipt', path: '/rec/1.json', operation: 'accept', state: 'pass' }],
        plans: [],
        progress: { denominator: 2, doneConfirmed: 0, conflicts: 0 },
        ready: true,
      },
      {
        id: 'S2', label: '단계 2', goal: '2단계 목표', sourceId: 'T',
        requirementsKnown: true, requires: [], accepts: [], plans: [],
        progress: { denominator: 1, doneConfirmed: 0, conflicts: 0 },
        ready: true,
      }
    ],
  }];

  e.page.receive({ seq: 1, gen: 9, generatedAt: 1000, sessions: [], roadmaps });

  // 1. Switch to plans view
  click(e, '#rail [data-key="plans"]');
  assert.equal(e.page.state.ui.view, 'plans');

  // Verify sheet is not open initially and no elements are inert
  assert.equal(e.byId.main.querySelector('.rm-sheet-dialog[open]'), null, 'sheet not open initially');
  assert.equal(e.byId.main.querySelectorAll('[inert]').length, 0, 'no background elements inert');

  // 2. Open S1 sheet by clicking card button
  const card1 = e.byId.main.querySelector('[data-act="exp"][data-key="rm-stage:rm_test:S1"]');
  assert.ok(card1, 'card button exists');
  card1.focus();
  assert.equal(e.document.activeElement, card1);
  click(e, '[data-act="exp"][data-key="rm-stage:rm_test:S1"]');

  // Verify sheet opened
  const sheet = e.byId.main.querySelector('.rm-sheet-dialog[open]');
  assert.ok(sheet, 'sheet is open');
  assert.equal(sheet.getAttribute('data-rm-detail'), 'S1');
  assert.ok(sheet.getAttribute('aria-modal') === 'true', 'aria-modal is true');

  // Verify focus moved into sheet (to active tab or close button)
  assert.ok(sheet.contains(e.document.activeElement), 'focus moved into sheet upon open');

  // Verify background elements are marked inert
  const inerts = e.byId.main.querySelectorAll('[inert]');
  assert.ok(inerts.length > 0, 'background elements are inert while sheet is open');

  // 3. Tab switching via click
  const tabEv = sheet.querySelector('.rm-sheet-tab[data-tab="evidence"]');
  assert.ok(tabEv, 'evidence tab button exists');
  e.fire(tabEv, 'click');
  assert.equal(e.page.state.ui.roadmapTab, 'evidence');
  const curSheet = e.byId.main.querySelector('.rm-sheet-dialog[open]');
  assert.ok(curSheet.querySelector('#rm-panel-evidence') && curSheet.querySelector('#rm-panel-evidence').getAttribute('hidden') === null, 'evidence panel is visible');
  assert.ok(curSheet.querySelector('#rm-panel-summary') && curSheet.querySelector('#rm-panel-summary').hasAttribute('hidden'), 'summary panel is hidden');

  // 4. Tab switching via keyboard (ArrowRight from evidence to history)
  const tabEvCur = curSheet.querySelector('.rm-sheet-tab[data-tab="evidence"]');
  tabEvCur.focus();
  e.fire(tabEvCur, 'keydown', { key: 'ArrowRight' });
  assert.equal(e.page.state.ui.roadmapTab, 'history');
  const curSheet2 = e.byId.main.querySelector('.rm-sheet-dialog[open]');
  assert.ok(curSheet2.querySelector('#rm-panel-history') && curSheet2.querySelector('#rm-panel-history').getAttribute('hidden') === null, 'history panel is visible');
  assert.equal(curSheet2.querySelector('.rm-sheet-empty-history').textContent, '기록 없음');

  // Home key moves to first tab (summary)
  const tabHist = curSheet2.querySelector('.rm-sheet-tab[data-tab="history"]');
  tabHist.focus();
  e.fire(tabHist, 'keydown', { key: 'Home' });
  assert.equal(e.page.state.ui.roadmapTab, 'summary');
  const curSheet3 = e.byId.main.querySelector('.rm-sheet-dialog[open]');
  assert.ok(curSheet3.querySelector('#rm-panel-summary') && curSheet3.querySelector('#rm-panel-summary').getAttribute('hidden') === null, 'summary panel is visible');

  // The fixture does not implement the browser's default Tab action; emulate only
  // that default after dispatch, while the controller handles boundary wrapping.
  const closeControl = curSheet3.querySelector('.rm-sheet-close-btn');
  closeControl.id = 'sheet-close';
  const panel = curSheet3.querySelector('#rm-panel-summary');
  panel.innerHTML += '<button id="panel-first">first</button><button id="panel-last">last</button><div inert><button id="inert-button">inert</button></div><div hidden><button id="hidden-button">hidden</button></div>';
  const tabOrder = [closeControl, curSheet3.querySelector('#rm-tab-summary'), panel.querySelector('#panel-first'), panel.querySelector('#panel-last')];
  const visited = [e.document.activeElement.id];
  for (const shiftKey of [false, false, false, true]) {
    const before = e.document.activeElement;
    const ev = e.fire(before, 'keydown', { key: 'Tab', shiftKey });
    if (!ev.defaultPrevented) {
      const next = tabOrder.indexOf(before) + (shiftKey ? -1 : 1);
      if (tabOrder[next]) tabOrder[next].focus();
    }
    visited.push(e.document.activeElement.id);
  }
  assert.deepEqual(visited, ['rm-tab-summary', 'panel-first', 'panel-last', 'sheet-close', 'panel-last']);

  // 5. Close sheet via visible 닫기 button
  const curSheetLatest = e.byId.main.querySelector('.rm-sheet-dialog[open]');
  const closeBtn = curSheetLatest.querySelector('.rm-sheet-close-btn');
  assert.ok(closeBtn, 'close button exists');
  e.fire(closeBtn, 'click');

  assert.equal(e.byId.main.querySelector('.rm-sheet-dialog[open]'), null, 'sheet is closed');
  assert.equal(e.byId.main.querySelectorAll('[inert]').length, 0, 'background is no longer inert');
  assert.equal(e.document.activeElement, e.byId.main.querySelector('[data-act="exp"][data-key="rm-stage:rm_test:S1"]'), 'focus returned to opening card button');

  // 6. Open sheet again and close via Escape key
  click(e, '[data-act="exp"][data-key="rm-stage:rm_test:S1"]');
  const sheet2 = e.byId.main.querySelector('.rm-sheet-dialog[open]');
  assert.ok(sheet2, 'sheet reopened');
  e.fire(e.document.activeElement, 'keydown', { key: 'Escape' });
  assert.equal(e.byId.main.querySelector('.rm-sheet-dialog[open]'), null, 'sheet closed on Escape');
  assert.equal(e.document.activeElement, e.byId.main.querySelector('[data-act="exp"][data-key="rm-stage:rm_test:S1"]'), 'focus returned on Escape');

  // 7. Vanishing card fallback: open S1, then model updates and S1 is gone (only S2 remains)
  click(e, '[data-act="exp"][data-key="rm-stage:rm_test:S1"]');
  assert.ok(e.byId.main.querySelector('.rm-sheet-dialog[open]'), 'sheet is open before vanishing update');

  const updatedRoadmaps = [{
    roadmapId: 'rm_test',
    projectionPath: '/path/test.json',
    revision: 2,
    checkedAt: new Date(2000).toISOString(),
    stale: false,
    error: null,
    tracks: [{ id: 'T', label: 'Track T', stageIds: ['S2'] }],
    stages: [
      {
        id: 'S2', label: '단계 2', goal: '2단계 목표', sourceId: 'T',
        requirementsKnown: true, requires: [], accepts: [], plans: [],
        progress: { denominator: 1, doneConfirmed: 0, conflicts: 0 },
        ready: true,
      }
    ],
  }];

  e.advance(600);
  e.page.receive({ seq: 2, gen: 9, generatedAt: 2000, sessions: [], roadmaps: updatedRoadmaps });

  const vanishedSheet = e.byId.main.querySelector('.rm-sheet-dialog[open]');
  assert.ok(vanishedSheet, 'sheet remains open after stage vanished');
  assert.match(vanishedSheet.textContent, /이 단계는 갱신으로 사라졌습니다/);
  assert.ok(vanishedSheet.contains(e.document.activeElement), 'notice receives focus inside the sheet');
  e.fire(vanishedSheet.querySelector('.rm-sheet-close-btn'), 'click');
  assert.equal(e.byId.main.querySelector('.rm-sheet-dialog[open]'), null, 'notice closes on request');
  const activeEl = e.document.activeElement;
  assert.ok(activeEl, 'an element has focus');
  assert.ok(e.byId.main.contains(activeEl), 'focus is not on a detached node');
  assert.ok(
    activeEl.classList.contains('rm-title') || activeEl.classList.contains('rm-col-title') || activeEl.tagName.startsWith('H'),
    'focus returned to a surviving plans heading: ' + (activeEl.className || activeEl.tagName)
  );
  click(e, '[data-act="exp"][data-key="rm-stage:rm_test:S2"]');
  e.advance(600);
  e.page.receive({ seq: 3, gen: 9, generatedAt: 3000, sessions: [], roadmaps: [] });
  const emptyNotice = e.byId.main.querySelector('.rm-sheet-dialog[open]');
  assert.match(emptyNotice.textContent, /이 단계는 갱신으로 사라졌습니다/);
  e.fire(e.document.activeElement, 'keydown', { key: 'Escape' });
  assert.equal(e.byId.main.querySelector('.rm-sheet-dialog[open]'), null);
  assert.equal(e.document.activeElement, e.byId.main.querySelector('.rm-title'));

  // 8. Purity check: clicking card or tab made zero server POSTs or decisions
  const nonDataFetches = e.fetches.filter(f => f.url !== '/data.json');
  assert.equal(nonDataFetches.length, 0, 'zero mutation POST or decision calls');
  assert.deepEqual(e.errors, []);
});

test('attention jump respects both reduced-motion preference values', () => {
  for (const reduced of [true, false]) {
    const e = makeController({ modules: ['icons', 'view', 'plan-view', 'roadmap-view', 'workers-view', 'convo-view', 'shell', 'annotate'] });
    e.ctx.matchMedia = query => ({ matches: query === '(prefers-reduced-motion: reduce)' && reduced });
    e.page.receive({ seq: 1, gen: 9, generatedAt: 1000, sessions: [], roadmaps: [{
      roadmapId: 'rm', tracks: [{ id: 'T', stageIds: ['S'] }],
      stages: [{ id: 'S', requirementsKnown: true, requires: [], accepts: [], plans: [], progress: { denominator: 1, doneConfirmed: 0, conflicts: 0 }, ready: true }]
    }] });
    click(e, '#rail [data-key="plans"]');
    const attention = e.byId.main.querySelector('#rm-attention');
    assert.ok(attention);
    let options;
    attention.scrollIntoView = value => { options = value; };
    click(e, '[data-act="rm-attn-jump"]');
    assert.equal(options.behavior, reduced ? 'auto' : 'smooth');
  }
});
